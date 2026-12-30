import type { CreateSimEventInput } from './context'
import { planSeizureTransfer } from '../selectors/seizureSelectors'
import { nameParam, entityRef } from '../types/event'
import type { Aim } from '../types/goal'
import type { TaskOutcomeKind } from '../types/task'
import type { WorldState } from '../types/world'
import { getOwnerNameKey, getOwnerNameRefForEmit } from '../utils/ownerNames'
import type { PersonId, HoldingId, PolityId, ProvinceId, LandContractId } from '../types/ids'
import type { LandContract } from '../types/landContract'
import { getClaimableHoldingOwner } from '../selectors/landClaimSelectors'
import { canSeizureSucceed, findActiveClaimForHolding } from '../selectors/seizureProgressSelectors'
import type { SimulationConfig } from '../config/defaultConfig'
import type { ProjectId, HouseId } from '../types/ids'
import type {
  Project,
  LandClaimProject,
  ContractRevisionProject,
  SubjugationProject,
  ProjectBudget,
  ProjectKind,
  ExecuteSeizureProject,
} from '../types/project'
import type { HoldingImprovementKind } from '../types/holdingImprovement'
import type { Province } from '../types/province'
import {
  getHoldingImprovementLevel,
  canBuildHoldingImprovement,
  canBuildRealEstateAsset,
} from '../selectors/holdingImprovementSelectors'
import { getHoldingDevelopment } from '../selectors/holdingImprovementSelectors'
import { computeSlotCapacity } from '../selectors/terrainTraitSelectors'
import {
  hasCapacityPressure,
  hasEmploymentSlack,
  getHoldingUnemployedPopSize,
} from '../selectors/popSelectors'
import { estimateRealEstateSalePrice } from '../selectors/realEstateSelectors'
import { selectMostVulnerableHouseOwnedAsset } from '../selectors/realEstateSeizureSelectors'
import type { RealEstateKind } from '../types/realEstateAsset'
import type { PopStratum } from '../types/popGroup'
import { getPopStratum } from '../types/popGroup'
import { REAL_ESTATE_DEFINITIONS } from '../config/realEstateDefinitions'
import { IMPROVEMENT_DEFINITIONS } from '../config/improvementDefinitions'
import { marketResourcePriceKey } from '../types/resourceEconomy'
import { getSmoothedPriceOrBase } from '../config/resourceEconomyDefinitions'
import { selectProductivityImprovementForBottleneck } from '../selectors/productivityBottleneckSelectors'
import {
  computeProjectMaterialBaseUnits,
  getProjectMaterialRequirements,
  getProjectMarketKey,
} from '../selectors/projectMaterialSelectors'
import { createProjectId } from '../types/ids'
import {
  addProjectToIndexMut,
  aimKindToProjectKind,
  isDiplomaticProjectKind,
  getProjectDeadlineWeeks,
} from '../mutations/projectMutations'
import { getRightForTarget, getPolityIdForRightTarget } from '../selectors/politicalRightSelectors'
import { selectProjectSupervisor } from '../selectors/projectSelectors'
import { selectMovementBeneficiary } from '../selectors/goalSelectors'
import { getProvinceHoldings, getLandContractGrantor } from '../selectors/landContractSelectors'
import {
  politiesShareOwnerHouse,
  getHouseDomainConsolidationSinkPolityId,
  getHousePrimaryPolityId,
} from '../selectors/polityRelations'
import {
  resolveLandGrantDonor,
  resolveCadetBranchTransfer,
  resolveRepublicHouseFounding,
  canPromotePolityRank,
  selectRankPromotionApprover,
} from '../selectors/petitionSelectors'
import type { PolityRank } from '../types/polity'
import { getPolityLeader } from '../selectors/officeSelectors'
import { getInitialProjectStageKey, getNextProjectStageKey } from '../config/projectStageSequences'
import { resolveImmediateStages } from './projectStageSystem'
import { createSeizureProcessMut, updateSeizureProgressMut } from '../mutations/seizureMutations'
import { getRoleScore, abilityOutputFactor } from '../selectors/abilitySelectors'
import { buildSeizureStartedInput } from './seizureClaimEvents'
import { recordHostileActMut } from '../mutations/hostilityMutations'
import { buildRelationTransitionInput } from './relationEvents'

// --- prepare_project completion ---

export function handlePrepareProjectCompletionMut(
  ws: WorldState,
  config: SimulationConfig,
  aim: Aim,
  creatorPersonId: PersonId,
  absoluteWeek: number,
  emitEvent: (input: CreateSimEventInput) => void,
  outcome: TaskOutcomeKind,
): void {
  const projectKind = aimKindToProjectKind(aim.kind)
  if (!projectKind) {
    ws.aims[aim.id] = { ...aim, activeTaskId: undefined } as unknown as Aim
    return
  }

  if (outcome === 'failure') {
    ws.aims[aim.id] = { ...aim, activeTaskId: undefined } as unknown as Aim
    return
  }

  const fields = buildProjectFieldsForAim(ws, config, aim, projectKind)
  if (!fields) {
    ws.aims[aim.id] = { ...aim, activeTaskId: undefined } as unknown as Aim
    return
  }

  // v0.44 §6.4: personal_training は本人が owner/creator/supervisor を兼ねる (選定しない)
  // 影響力個人中心化 Phase 1b: 運動は sponsoredPersonId (推薦 member) を supervisor に固定する。
  //   auto 選定を bypass しないと評判が別人に付き dual-tag が誤ったキャリアに流入する (load-bearing)。
  const supervisorId =
    projectKind === 'personal_training'
      ? creatorPersonId
      : projectKind === 'movement_campaign'
        ? ((fields as { sponsoredPersonId?: PersonId }).sponsoredPersonId ?? creatorPersonId)
        : (selectProjectSupervisor(ws, config, aim.owner, projectKind, creatorPersonId) ??
          creatorPersonId)

  const projectId: ProjectId = createProjectId(ws.nextProjectId)
  const baseTargetProgress =
    outcome === 'partial'
      ? config.projectDefaultTargetProgress + config.prepareProjectPartialTargetProgressPenalty
      : config.projectDefaultTargetProgress

  const project: Project = {
    id: projectId,
    owner: aim.owner,
    origin: { kind: 'aim', aimId: aim.id },
    kind: projectKind,
    creatorPersonId,
    supervisorPersonId: supervisorId,
    status: 'active',
    progress: 0,
    targetProgress: baseTargetProgress,
    createdWeek: absoluteWeek,
    deadlineWeek: absoluteWeek,
    reasonIds: [...aim.reasonIds],
    ...fields,
  } as Project

  const resolvedDeadlineWeeks = getProjectDeadlineWeeks(
    config,
    project.kind,
    project.targetProgress,
  )
  const resolvedDeadlineWeek = aim.deadlineWeek
    ? Math.min(aim.deadlineWeek, absoluteWeek + resolvedDeadlineWeeks)
    : absoluteWeek + resolvedDeadlineWeeks
  const finalProject = { ...project, deadlineWeek: resolvedDeadlineWeek }
  ws.projects[projectId] = finalProject

  ws.nextProjectId++
  addProjectToIndexMut(ws, finalProject)

  resolveImmediateStages(ws, config, projectId, absoluteWeek)

  ws.aims[aim.id] = { ...aim, activeTaskId: undefined } as unknown as Aim

  const ownerNameKey = getOwnerNameKey(ws, aim.owner)
  emitEvent({
    type: 'PROJECT_STARTED',
    importance: 'minor',
    messageKey: 'project.started',
    messageParams: {
      owner: nameParam(getOwnerNameRefForEmit(ws, aim.owner).category, ownerNameKey),
      kind: project.kind,
    },
    entityRefs: [entityRef(aim.owner.kind, aim.owner.id, 'owner', ownerNameKey)],
  })
}

// v0.59 追補③: 改良 develop_holding プロジェクトの必要予算を算出する共有 helper。
//   base × level 乗数 × 地形コスト乗数 × (各 feature コスト乗数の積) × budget margin。
//   地形/地物コスト乗数は未定義なら 1.0 (割引なし)。RNG 不使用・純関数。
export function computeImprovementProjectCost(
  config: SimulationConfig,
  province: Province,
  improvementKind: HoldingImprovementKind,
  targetLevel: number,
): number {
  const base = config.developHoldingProjectBaseCostByImprovementKind[improvementKind]
  const levelMult = config.improvementLevelCostMultiplier[targetLevel] ?? 1
  const terrainMult =
    config.holdingImprovementTerrainCostMultiplier[improvementKind]?.[province.terrain] ?? 1
  let featureMult = 1
  for (const f of province.features) {
    featureMult *= config.holdingImprovementFeatureCostMultiplier[improvementKind]?.[f] ?? 1
  }
  return base * levelMult * terrainMult * featureMult * config.projectBudgetMarginMultiplier
}

// v0.33 §11.2: IMPROVEMENT_DEFINITIONS 駆動。canBuildHoldingImprovement で候補を絞り
// （生 maxLevel の >= 比較は undefined を無制限と誤読するため使わない）、
// capacityRole='capacity' を優先、不足 occupation を増やせる kind を優先、同条件は level 最小。
function selectImprovementKind(
  ws: WorldState,
  config: SimulationConfig,
  holdingId: HoldingId,
): HoldingImprovementKind | undefined {
  const buildable = (Object.keys(IMPROVEMENT_DEFINITIONS) as HoldingImprovementKind[]).filter((k) =>
    canBuildHoldingImprovement(ws, config, holdingId, k),
  )
  if (buildable.length === 0) return undefined

  // v0.52: 最低 level の buildable infrastructure を選ぶ。
  let bestKind: HoldingImprovementKind | undefined
  let bestLevel = Infinity
  for (const k of buildable) {
    const curLevel = getHoldingImprovementLevel(ws, holdingId, k)
    if (curLevel < bestLevel) {
      bestLevel = curLevel
      bestKind = k
    }
  }
  return bestKind
}

function selectRealEstateKind(
  ws: WorldState,
  config: SimulationConfig,
  holdingId: HoldingId,
): RealEstateKind | undefined {
  const holding = ws.holdings[holdingId]
  if (!holding) return undefined
  const province = ws.provinces[holding.provinceId]
  if (!province) return undefined

  const assetIds = ws.realEstateAssetIndex.byHolding[holdingId as string] ?? []
  const slotCap = computeSlotCapacity(config, holding.kind, province.traits)
  const usedSlots = assetIds.length
  const hasSlotRoom = usedSlots < slotCap

  const unemployedByStratum: Record<PopStratum, number> = {
    lower: getHoldingUnemployedPopSize(ws, holdingId, 'lower'),
    middle: getHoldingUnemployedPopSize(ws, holdingId, 'middle'),
    upper: getHoldingUnemployedPopSize(ws, holdingId, 'upper'),
  }
  const noLaborDiscount = config.developRealEstateNoLaborDiscountFactor

  const ALL_KINDS = Object.keys(REAL_ESTATE_DEFINITIONS) as RealEstateKind[]
  let bestKind: RealEstateKind | undefined
  let bestEffectiveGain = 0
  for (const kind of ALL_KINDS) {
    const def = REAL_ESTATE_DEFINITIONS[kind]
    if (!canBuildRealEstateAsset(ws, holdingId, kind)) continue
    const maxLevel = def.maxLevelByHoldingKind[holding.kind] ?? 3
    const hasUpgradeable = assetIds.some((aId) => {
      const a = ws.realEstateAssets[aId]
      return a && a.realEstateKind === kind && a.level < maxLevel && !a.owner
    })
    if (!hasUpgradeable && !hasSlotRoom) continue
    const terrainMult = config.realEstateTerrainCapacityMultiplier[kind][province.terrain] ?? 1.0
    let totalGain = 0
    for (const slot of def.employmentSlots) {
      const laborFactor =
        unemployedByStratum[getPopStratum(slot.popType)] > 0 ? 1.0 : noLaborDiscount
      totalGain += slot.capacityPerLevel * terrainMult * laborFactor
    }
    if (totalGain > bestEffectiveGain) {
      bestEffectiveGain = totalGain
      bestKind = kind
    }
  }
  return bestKind
}

// 調査 §1.6: 文化系 project (wealth コストを持つ) を作成して良いか。
// 作成時に house が払えなければ false → project を作らず aim を待機させ、完了時の
// silent no-op (PROJECT_COMPLETED は出るが効果ゼロ) を未然に防ぐ。
function canAffordCulturalProject(
  ws: WorldState,
  houseId: HouseId | undefined,
  cost: number,
): boolean {
  if (!houseId) return false
  const house = ws.houses[houseId]
  return house !== undefined && house.active && house.wealth >= cost
}

function buildProjectFieldsForAim(
  ws: WorldState,
  config: SimulationConfig,
  aim: Aim,
  projectKind: string,
): Record<string, unknown> | undefined {
  switch (projectKind) {
    case 'develop_holding': {
      const holdingId = aim.target?.kind === 'holding' ? aim.target.id : undefined
      if (!holdingId) return undefined
      const holding = ws.holdings[holdingId]
      if (!holding) return undefined

      const refKey = `holding:${holdingId}`
      const existingPids = ws.projectIndex.byRelatedEntity[refKey] ?? []
      const hasActiveDev = existingPids.some((pid) => {
        const p = ws.projects[pid]
        return (
          p &&
          (p.kind === 'develop_holding' || p.kind === 'develop_real_estate') &&
          p.status === 'active'
        )
      })
      if (hasActiveDev) return undefined

      const holdingDev = getHoldingDevelopment(ws, config, holdingId)
      const hasCapPressure = hasCapacityPressure(ws, config, holdingId)
      // v0.55 §B: 失業スラックがあれば、満員でなくても雇用を生む不動産開発ルートへ (インフラより優先)。
      const hasSlack = hasEmploymentSlack(ws, config, holdingId)

      // v0.59 追補③: 品薄資源 (市場 shortage または食料 pressure) を生産している holding は、capacity
      //   増設より production_quality 改良 (例: 灌漑) を優先する。aim 生成 (goalSelectors) もボトルネックを
      //   トリガにするため、食料束縛で人口が capacity 未満・全員就業 (slack 無し) の holding でもこの分岐に
      //   到達する。hasSlack では gate しない (slack 無しでも改良する)。
      //   max level 到達で selectProductivityImprovementForBottleneck が undefined を返し自然に打ち止め。
      const prodKind = selectProductivityImprovementForBottleneck(ws, config, holdingId)
      if (prodKind) {
        const province = ws.provinces[holding.provinceId]
        if (province) {
          const currentLevel = getHoldingImprovementLevel(ws, holdingId, prodKind)
          const targetLevel = currentLevel + 1
          const required = computeImprovementProjectCost(config, province, prodKind, targetLevel)
          const baseProgress = config.developHoldingProjectBaseProgressByImprovementKind[prodKind]
          const progMult = config.improvementLevelProgressMultiplier[targetLevel] ?? 1
          return {
            // 'kind' を返さない → projectKind 'develop_holding' のまま (既存 improvement パスと同形)。
            holdingId,
            improvementKind: prodKind,
            targetImprovementLevel: targetLevel,
            currentStageKey: getInitialProjectStageKey('develop_holding'),
            budget: {
              required,
              allocated: 0,
              remaining: 0,
              spent: 0,
              source: { kind: 'owner' },
            } satisfies ProjectBudget,
            targetProgress: baseProgress * progMult,
          }
        }
      }

      if (hasCapPressure || hasSlack) {
        const realEstateKind = selectRealEstateKind(ws, config, holdingId)
        if (realEstateKind) {
          const holding = ws.holdings[holdingId]
          const maxLevel =
            REAL_ESTATE_DEFINITIONS[realEstateKind].maxLevelByHoldingKind[
              holding?.kind ?? 'manor'
            ] ?? 3
          const assetIds = ws.realEstateAssetIndex.byHolding[holdingId as string] ?? []
          const slotProvince = holding ? ws.provinces[holding.provinceId] : undefined
          const slotCap = computeSlotCapacity(
            config,
            holding?.kind ?? 'manor',
            slotProvince?.traits ?? [],
          )
          const hasSlotRoom = assetIds.length < slotCap
          const upgradeTarget = (() => {
            for (const aId of assetIds) {
              const a = ws.realEstateAssets[aId]
              if (a && a.realEstateKind === realEstateKind && a.level < maxLevel && !a.owner)
                return a
            }
            return undefined
          })()
          // スロット満杯かつ upgrade 対象もない → インフラ改良にフォールバック。
          if (hasSlotRoom || upgradeTarget) {
            const preferNewBuild = hasSlack && hasSlotRoom
            const effectiveUpgradeTarget = preferNewBuild ? undefined : upgradeTarget
            const targetLevel = effectiveUpgradeTarget ? effectiveUpgradeTarget.level + 1 : 1
            const baseCost = config.developRealEstateProjectBaseCost[realEstateKind]
            const costMult = config.improvementLevelCostMultiplier[targetLevel] ?? 1
            const required = baseCost * costMult * config.projectBudgetMarginMultiplier
            const baseProgress = config.developRealEstateProjectBaseProgress[realEstateKind]
            const progMult = config.improvementLevelProgressMultiplier[targetLevel] ?? 1
            return {
              kind: 'develop_real_estate',
              holdingId,
              realEstateKind,
              targetRealEstateAssetId: effectiveUpgradeTarget?.id,
              targetRealEstateLevel: targetLevel,
              currentStageKey: getInitialProjectStageKey('develop_real_estate'),
              budget: {
                required,
                allocated: 0,
                remaining: 0,
                spent: 0,
                source: { kind: 'owner' },
              } satisfies ProjectBudget,
              targetProgress: baseProgress * progMult,
            }
          }
        }
      }

      if (holdingDev >= config.developHoldingTargetDevelopmentThreshold) return undefined

      const improvementKind = selectImprovementKind(ws, config, holdingId)
      if (!improvementKind) return undefined

      const currentLevel = getHoldingImprovementLevel(ws, holdingId, improvementKind)
      const targetLevel = currentLevel + 1

      const improvementProvince = ws.provinces[holding.provinceId]
      if (!improvementProvince) return undefined
      // v0.59 追補③: 地形/地物コスト割引を共有 helper で適用。
      const required = computeImprovementProjectCost(
        config,
        improvementProvince,
        improvementKind,
        targetLevel,
      )

      const baseProgress =
        config.developHoldingProjectBaseProgressByImprovementKind[improvementKind]
      const progMult = config.improvementLevelProgressMultiplier[targetLevel] ?? 1

      return {
        holdingId,
        improvementKind,
        targetImprovementLevel: targetLevel,
        currentStageKey: getInitialProjectStageKey('develop_holding'),
        budget: {
          required,
          allocated: 0,
          remaining: 0,
          spent: 0,
          source: { kind: 'owner' },
        } satisfies ProjectBudget,
        targetProgress: baseProgress * progMult,
      }
    }
    case 'personal_training': {
      // v0.44 §6.5-4: aim.target.ability を trainingAbilityKey にコピーする
      if (aim.owner.kind !== 'person') return undefined
      const abilityKey = aim.target?.kind === 'ability' ? aim.target.ability : undefined
      if (!abilityKey) return undefined
      return {
        traineePersonId: aim.owner.id,
        trainingAbilityKey: abilityKey,
        currentStageKey: getInitialProjectStageKey('personal_training'),
        targetProgress: config.personalTrainingTargetProgress,
      }
    }
    case 'promote_policy_shift': {
      const polityId = aim.target?.kind === 'polity' ? aim.target.id : undefined
      const houseId = aim.owner.kind === 'house' ? aim.owner.id : undefined
      return {
        polityId,
        houseId,
        currentStageKey: getInitialProjectStageKey('promote_policy_shift'),
      }
    }
    case 'acquire_political_right': {
      const houseId = aim.owner.kind === 'house' ? aim.owner.id : undefined
      const rightTarget =
        aim.target?.kind === 'political_right_target' ? aim.target.target : undefined
      if (!houseId || !rightTarget) return undefined
      // target から対象 polity を導出 (§13.3)
      const polityId = getPolityIdForRightTarget(ws, rightTarget)
      if (!polityId) return undefined
      // 既に right が付いたなら作らない (aim は待機後に失効する)
      if (getRightForTarget(ws, rightTarget)) return undefined
      if (!canAffordCulturalProject(ws, houseId, config.acquirePoliticalRightBaseCost))
        return undefined
      return {
        polityId,
        target: rightTarget,
        budget: config.acquirePoliticalRightBaseCost,
        spentBudget: 0,
        currentStageKey: getInitialProjectStageKey('acquire_political_right'),
      }
    }
    case 'movement_campaign': {
      // 影響力個人中心化 Phase 1b: 運動。owner=家・target=aim.target polity・
      // sponsoredPersonId=推薦 member (= supervisor = 受益者)。
      const houseId = aim.owner.kind === 'house' ? aim.owner.id : undefined
      const polityId = aim.target?.kind === 'polity' ? aim.target.id : undefined
      if (!houseId || !polityId) return undefined
      if (!canAffordCulturalProject(ws, houseId, config.movementProjectBaseCost)) return undefined
      const sponsoredPersonId = selectMovementBeneficiary(ws, config, houseId, polityId)
      if (!sponsoredPersonId) return undefined
      return {
        targetPolityId: polityId,
        sponsoredPersonId,
        budget: config.movementProjectBaseCost,
        spentBudget: 0,
        currentStageKey: getInitialProjectStageKey('movement_campaign'),
      }
    }
    case 'undermine_influence': {
      // v0.51 陰謀リファイン: owner=家・target=ライバル (家/人物)・polityId=自家の primary polity。
      // budget なし (v1 無料)。aim.target は covert aim 生成側 (pickHouseAim) が house/person で確定。
      const houseId = aim.owner.kind === 'house' ? aim.owner.id : undefined
      if (!houseId) return undefined
      const polityId = getHousePrimaryPolityId(ws, houseId)
      if (!polityId) return undefined
      const target =
        aim.target?.kind === 'house'
          ? ({ kind: 'house', id: aim.target.id } as const)
          : aim.target?.kind === 'person'
            ? ({ kind: 'person', id: aim.target.id } as const)
            : undefined
      if (!target) return undefined
      return {
        polityId,
        target,
        currentStageKey: getInitialProjectStageKey('undermine_influence'),
      }
    }
    case 'revoke_political_right': {
      // v0.51 陰謀リファイン: owner=家・target=ライバル保有の PoliticalRight (political_right_target)。
      // polityId は target から導出 (acquire と同形)。対象 right が既に消滅していれば作らない。
      const houseId = aim.owner.kind === 'house' ? aim.owner.id : undefined
      const rightTarget =
        aim.target?.kind === 'political_right_target' ? aim.target.target : undefined
      if (!houseId || !rightTarget) return undefined
      const polityId = getPolityIdForRightTarget(ws, rightTarget)
      if (!polityId) return undefined
      // 対象 right が消えている (= 失効済 or holder 交代) なら陰謀の意味がない
      if (!getRightForTarget(ws, rightTarget)) return undefined
      return {
        polityId,
        target: rightTarget,
        currentStageKey: getInitialProjectStageKey('revoke_political_right'),
      }
    }
    case 'replace_house_leader': {
      // v0.51 陰謀リファイン: owner=宗家・target=自家の分家 (house EntityRef)。
      const houseId = aim.owner.kind === 'house' ? aim.owner.id : undefined
      const targetHouseId = aim.target?.kind === 'house' ? aim.target.id : undefined
      if (!houseId || !targetHouseId) return undefined
      const cadet = ws.houses[targetHouseId]
      if (!cadet || !cadet.active) return undefined
      return {
        targetHouseId,
        currentStageKey: getInitialProjectStageKey('replace_house_leader'),
      }
    }
    case 'patronize_artist': {
      const houseId = aim.owner.kind === 'house' ? aim.owner.id : undefined
      // 調査 §1.6: 完了時の wealth 不足による silent no-op を防ぐため作成時に afford 判定。
      // 払えなければ project を作らず (!fields パスで aim は待機し wealth 回復後に再試行)。
      if (!canAffordCulturalProject(ws, houseId, config.patronizeArtistCost)) return undefined
      return {
        houseId,
        budget: config.patronizeArtistCost,
        spentBudget: 0,
        currentStageKey: getInitialProjectStageKey('patronize_artist'),
      }
    }
    case 'commission_chronicle': {
      const houseId = aim.owner.kind === 'house' ? aim.owner.id : undefined
      if (!canAffordCulturalProject(ws, houseId, config.commissionChronicleCost)) return undefined
      return {
        houseId,
        budget: config.commissionChronicleCost,
        spentBudget: 0,
        currentStageKey: getInitialProjectStageKey('commission_chronicle'),
      }
    }
    case 'acquire_land': {
      if (aim.owner.kind !== 'polity') return undefined
      const target = findAcquireTargetForProject(ws, aim)
      if (!target) return undefined
      return {
        holdingId: target.holdingId,
        provinceId: target.provinceId,
        counterpartyPolityId: target.targetPolityId,
        preparation: 0,
        leverage: 0,
        commitment: 0,
        currentStageKey: getInitialProjectStageKey('acquire_land'),
      }
    }
    case 'wage_subjugation': {
      if (aim.owner.kind !== 'polity') return undefined
      if (aim.target?.kind !== 'polity') return undefined
      const targetPolity = ws.polities[aim.target.id]
      if (!targetPolity || !targetPolity.active) return undefined
      return {
        counterpartyPolityId: aim.target.id,
        preparation: 0,
        leverage: 0,
        commitment: 0,
        currentStageKey: getInitialProjectStageKey('wage_subjugation'),
      }
    }
    case 'improve_contract_terms': {
      if (aim.owner.kind !== 'polity') return undefined
      const target = findImproveTargetForProject(ws, config, aim)
      if (!target) return undefined
      return {
        holdingId: target.holdingId,
        landContractId: target.contractId,
        counterpartyPolityId: target.targetPolityId,
        preparation: 0,
        leverage: 0,
        commitment: 0,
        currentStageKey: getInitialProjectStageKey('improve_contract_terms'),
      }
    }
    case 'demand_tax_increase': {
      if (aim.owner.kind !== 'polity') return undefined
      const target = findDemandTaxIncreaseTargetForProject(ws, config, aim)
      if (!target) return undefined
      return {
        holdingId: target.holdingId,
        landContractId: target.contractId,
        counterpartyPolityId: target.targetPolityId,
        preparation: 0,
        leverage: 0,
        commitment: 0,
        currentStageKey: getInitialProjectStageKey('demand_tax_increase'),
      }
    }
    // v0.47 §8-9 分封。donor Polity / grant 対象 holding を選定し petition project を組む。
    case 'request_land_grant': {
      if (aim.owner.kind !== 'person') return undefined
      const personId = aim.owner.id
      const person = ws.persons[personId]
      if (!person) return undefined
      const resolved = resolveLandGrantDonor(ws, config, personId)
      if (!resolved) return undefined
      const approver = getPolityLeader(ws, resolved.donorPolityId)
      return {
        petitionerPersonId: personId,
        donorPolityId: resolved.donorPolityId,
        targetHoldingId: resolved.holdingId,
        ...(person.houseId !== undefined && { parentHouseId: person.houseId }),
        ...(approver !== undefined && { approverPersonId: approver }),
        currentStageKey: getInitialProjectStageKey('request_land_grant'),
      }
    }
    // v0.47 §11 Polity 譲渡による分家。宗家の譲渡対象 Polity を選定する。
    case 'request_cadet_branch_title_transfer': {
      if (aim.owner.kind !== 'person') return undefined
      const personId = aim.owner.id
      const resolved = resolveCadetBranchTransfer(ws, config, personId)
      if (!resolved) return undefined
      return {
        petitionerPersonId: personId,
        parentHouseId: resolved.parentHouseId,
        targetPolityId: resolved.targetPolityId,
        currentStageKey: getInitialProjectStageKey('request_cadet_branch_title_transfer'),
      }
    }
    // v0.47 §13 共和国 House 創設。
    case 'republic_house_foundation': {
      if (aim.owner.kind !== 'person') return undefined
      const personId = aim.owner.id
      const resolved = resolveRepublicHouseFounding(ws, config, personId)
      if (!resolved) return undefined
      return {
        petitionerPersonId: personId,
        commonwealthPolityId: resolved.commonwealthPolityId,
        currentStageKey: getInitialProjectStageKey('republic_house_foundation'),
      }
    }
    // v0.47 §5 陞爵。owner Polity を 1 段上の rank へ昇格する petition。
    case 'request_rank_promotion': {
      if (aim.owner.kind !== 'polity') return undefined
      const polityId = aim.owner.id
      const polity = ws.polities[polityId]
      if (!polity) return undefined
      const newRank = (polity.rank - 1) as PolityRank
      if (!canPromotePolityRank(ws, config, polityId, newRank)) return undefined
      const approver = selectRankPromotionApprover(ws, polityId)
      return {
        polityId,
        newRank,
        ...(approver !== undefined && { approverPersonId: approver }),
        currentStageKey: getInitialProjectStageKey('request_rank_promotion'),
      }
    }
    // v0.47 §12 一円支配集約。集約先 sink Polity を選定する。
    case 'consolidate_internal_contracts': {
      if (aim.owner.kind !== 'house') return undefined
      const houseId = aim.owner.id
      const sink = getHouseDomainConsolidationSinkPolityId(ws, config, houseId)
      if (!sink) return undefined
      return {
        houseId,
        sinkPolityId: sink,
        currentStageKey: getInitialProjectStageKey('consolidate_internal_contracts'),
      }
    }
    case 'acquire_real_estate': {
      const holdingId = aim.target?.kind === 'holding' ? aim.target.id : undefined
      if (!holdingId) return undefined
      const refKey = `holding:${holdingId}`
      const existingPids = ws.projectIndex.byRelatedEntity[refKey] ?? []
      const hasActiveAcquire = existingPids.some((pid) => {
        const p = ws.projects[pid]
        return p && p.kind === 'acquire_real_estate' && p.status === 'active'
      })
      if (hasActiveAcquire) return undefined
      const assetIds = ws.realEstateAssetIndex.byHolding[holdingId as string] ?? []
      let targetAsset: { id: import('../types/ids').RealEstateAssetId } | undefined
      for (const aId of assetIds) {
        const a = ws.realEstateAssets[aId]
        if (a && !a.owner) {
          targetAsset = a
          break
        }
      }
      if (!targetAsset) return undefined
      const asset = ws.realEstateAssets[targetAsset.id]
      if (!asset) return undefined
      const salePrice = estimateRealEstateSalePrice(ws, config, asset)
      if (salePrice <= 0) return undefined
      return {
        holdingId,
        targetRealEstateAssetId: targetAsset.id,
        salePrice,
        currentStageKey: getInitialProjectStageKey('acquire_real_estate'),
        budget: {
          required: salePrice,
          allocated: 0,
          remaining: 0,
          spent: 0,
          source: { kind: 'owner' },
        } satisfies ProjectBudget,
        targetProgress: config.projectDefaultTargetProgress,
      }
    }
    case 'upgrade_owned_real_estate': {
      const holdingId = aim.target?.kind === 'holding' ? aim.target.id : undefined
      if (!holdingId) return undefined
      if (aim.owner.kind !== 'house') return undefined
      const ownerKey = `house:${aim.owner.id as string}`
      const ownedAssetIds = ws.realEstateAssetIndex.byOwner[ownerKey] ?? []
      const holding = ws.holdings[holdingId]
      if (!holding) return undefined

      const refKey = `holding:${holdingId}`
      const existingPids = ws.projectIndex.byRelatedEntity[refKey] ?? []

      let bestAssetId: import('../types/ids').RealEstateAssetId | undefined
      let bestLevel = Infinity
      for (const aId of ownedAssetIds) {
        const a = ws.realEstateAssets[aId]
        if (!a || (a.holdingId as string) !== (holdingId as string)) continue
        const def = REAL_ESTATE_DEFINITIONS[a.realEstateKind]
        const maxLevel = def.maxLevelByHoldingKind[holding.kind] ?? 3
        if (a.level >= maxLevel) continue
        const hasConflict = existingPids.some((pid) => {
          const p = ws.projects[pid]
          if (!p || p.status !== 'active') return false
          if (p.kind === 'upgrade_owned_real_estate' || p.kind === 'develop_real_estate') {
            return (
              'targetRealEstateAssetId' in p &&
              (p.targetRealEstateAssetId as string) === (aId as string)
            )
          }
          return false
        })
        if (hasConflict) continue
        if (a.level < bestLevel) {
          bestLevel = a.level
          bestAssetId = aId
        }
      }
      if (!bestAssetId) return undefined
      const bestAsset = ws.realEstateAssets[bestAssetId]
      if (!bestAsset) return undefined
      const upgradeCost =
        (config.developRealEstateProjectBaseCost[bestAsset.realEstateKind] ?? 30) *
        (bestAsset.level + 1)
      return {
        holdingId,
        targetRealEstateAssetId: bestAssetId,
        realEstateKind: bestAsset.realEstateKind,
        targetRealEstateLevel: bestAsset.level + 1,
        currentStageKey: getInitialProjectStageKey('upgrade_owned_real_estate'),
        budget: {
          required: upgradeCost,
          allocated: 0,
          remaining: 0,
          spent: 0,
          source: { kind: 'owner' },
        } satisfies ProjectBudget,
        targetProgress:
          config.developRealEstateProjectBaseProgress[bestAsset.realEstateKind] ?? 100,
      }
    }
    // v0.53 押領: 対象 asset は scoring と同一 selector で確定 (C1)。budget なし。
    case 'seize_real_estate_income': {
      if (aim.owner.kind !== 'polity') return undefined
      const holdingId = aim.target?.kind === 'holding' ? aim.target.id : undefined
      if (!holdingId) return undefined
      // v0.69: 直前の押領 Project が終わったばかりの holding では起案しない (候補化と同じ条件)
      const cooldownUntil = ws.holdings[holdingId]?.realEstateSeizureCooldownUntilWeek
      if (cooldownUntil !== undefined && ws.absoluteWeek < cooldownUntil) return undefined
      const pick = selectMostVulnerableHouseOwnedAsset(ws, config, aim.owner.id, holdingId)
      if (!pick) return undefined
      return {
        holdingId,
        targetRealEstateAssetId: pick.asset.id,
        currentStageKey: getInitialProjectStageKey('seize_real_estate_income'),
      }
    }
    // v0.53 上納拒否: aim target holding の terminal contract (自分が grantee・非 root・active default なし) を確定。
    case 'withhold_land_contract_tax': {
      if (aim.owner.kind !== 'polity') return undefined
      const polityId = aim.owner.id
      const holdingId = aim.target?.kind === 'holding' ? aim.target.id : undefined
      const contractIds = ws.landContractIndex.byGranteePolity[polityId] ?? []
      let targetContractId: import('../types/ids').LandContractId | undefined
      let resolvedHoldingId = holdingId
      for (const cid of contractIds) {
        const contract = ws.landContracts[cid]
        if (!contract || contract.rootAuthorityId) continue
        if (contract.terms.taxRateToGrantor <= 0) continue
        if (
          contract.taxDefaultCooldownUntilWeek !== undefined &&
          ws.absoluteWeek < contract.taxDefaultCooldownUntilWeek
        )
          continue
        if (ws.landContractDefaultIndex.byContract[contract.id as string]) continue
        if (holdingId && (contract.holdingId as string) !== (holdingId as string)) continue
        targetContractId = contract.id
        resolvedHoldingId = contract.holdingId ?? holdingId
        break
      }
      if (!targetContractId || !resolvedHoldingId) return undefined
      return {
        holdingId: resolvedHoldingId,
        targetLandContractId: targetContractId,
        currentStageKey: getInitialProjectStageKey('withhold_land_contract_tax'),
      }
    }
    // v0.65 押領: aim owner (aggressor) が隣接 Province の他 Polity 保有 Holding を奪取する。
    //   対象 holding は goalSelectors の候補生成と同じ holdingTerminalPolityCache で defender を
    //   確定する。SeizureProcess 自体は execute_project stage 完了時 (後続タスク) に
    //   createSeizureProcessMut で生成するため、ここでは Project の骨組み (holdingId /
    //   defenderPolityId) のみを組み立てる。
    case 'execute_seizure': {
      if (aim.owner.kind !== 'polity') return undefined
      const holdingId = aim.target?.kind === 'holding' ? aim.target.id : undefined
      if (!holdingId) return undefined
      const defenderPolityId = ws.holdingTerminalPolityCache[holdingId]
      if (!defenderPolityId || (defenderPolityId as string) === (aim.owner.id as string)) {
        return undefined
      }
      if (
        !planSeizureTransfer(ws, { holdingId, aggressorPolityId: aim.owner.id, defenderPolityId })
      ) {
        return undefined
      }
      // v0.69: 押領が決着していない・決着したばかり・期限内に奪いきれる見込みがない holding では起案しない
      if (ws.seizureProcessIndex.byHolding[holdingId as string]) return undefined
      const protectedUntil = ws.holdings[holdingId]?.landClaimProtectedUntilWeek
      if (protectedUntil !== undefined && ws.absoluteWeek < protectedUntil) return undefined
      if (
        !canSeizureSucceed(ws, config, {
          holdingId,
          aggressorPolityId: aim.owner.id,
          defenderPolityId,
        })
      ) {
        return undefined
      }
      const refKey = `holding:${holdingId}`
      const existingPids = ws.projectIndex.byRelatedEntity[refKey] ?? []
      const hasActiveSeizure = existingPids.some((pid) => {
        const p = ws.projects[pid]
        return p && p.kind === 'execute_seizure' && p.status === 'active'
      })
      if (hasActiveSeizure) return undefined
      return {
        holdingId,
        defenderPolityId,
        currentStageKey: getInitialProjectStageKey('execute_seizure'),
      }
    }
    // v0.65 押領対抗: resist_seizure aim (defender) から counter_seizure Project を組み立てる。
    //   resist_seizure aim を生成する system はまだ存在しない (後続タスクの seizure_threat
    //   Pressure 経由になる予定) が、型・stage sequence は既に用意されているため execute_seizure
    //   と対称に実装しておく。
    case 'counter_seizure': {
      if (aim.owner.kind !== 'polity') return undefined
      const holdingId = aim.target?.kind === 'holding' ? aim.target.id : undefined
      if (!holdingId) return undefined
      const seizureProcessId = ws.seizureProcessIndex.byHolding[holdingId as string]
      if (!seizureProcessId) return undefined
      const seizureProcess = ws.seizureProcesses[seizureProcessId]
      if (!seizureProcess || seizureProcess.status !== 'active') return undefined
      if ((seizureProcess.defenderPolityId as string) !== (aim.owner.id as string)) return undefined
      return {
        holdingId,
        aggressorPolityId: seizureProcess.aggressorPolityId,
        seizureProcessId,
        currentStageKey: getInitialProjectStageKey('counter_seizure'),
      }
    }
    default:
      return { currentStageKey: getInitialProjectStageKey(projectKind as ProjectKind) }
  }
}

function findAcquireTargetForProject(
  ws: WorldState,
  aim: Aim,
): { targetPolityId: PolityId; provinceId: ProvinceId; holdingId: HoldingId } | undefined {
  if (aim.owner.kind !== 'polity' || aim.target?.kind !== 'province') return undefined
  for (const h of getProvinceHoldings(ws, aim.target.id)) {
    const targetPolityId = getClaimableHoldingOwner(ws, aim.owner.id, h)
    if (targetPolityId) return { targetPolityId, provinceId: aim.target.id, holdingId: h.id }
  }
  return undefined
}

// v0.69: 目標が狙った契約か。目標は契約の holding (無ければ province) を target に持つ。
function contractMatchesAimTarget(contract: LandContract, aim: Aim): boolean {
  if (!aim.target) return true
  if (aim.target.kind === 'holding') return contract.holdingId === aim.target.id
  if (aim.target.kind === 'province') return contract.provinceId === aim.target.id
  return false
}

type ContractRevisionTarget = {
  targetPolityId: PolityId
  holdingId: HoldingId
  contractId: LandContractId
}

function toContractRevisionTarget(
  ws: WorldState,
  contract: LandContract,
  targetPolityId: PolityId,
): ContractRevisionTarget | undefined {
  const holdingId = contract.holdingId ?? getProvinceHoldings(ws, contract.provinceId)[0]?.id
  return holdingId ? { targetPolityId, holdingId, contractId: contract.id } : undefined
}

// v0.69: 以前は目標の target を見ずに最初の契約を選び、税率が下限以下の契約を常に除外していたため、
//   別の土地の減税を求めたり、宗主契約の解除 (税率が下限の契約が対象) が起案できなかったりした。
function findImproveTargetForProject(
  ws: WorldState,
  config: SimulationConfig,
  aim: Aim,
): ContractRevisionTarget | undefined {
  if (aim.owner.kind !== 'polity') return undefined
  const polityId = aim.owner.id
  for (const cid of ws.landContractIndex.byGranteePolity[polityId] ?? []) {
    const contract = ws.landContracts[cid]
    if (!contract || !contractMatchesAimTarget(contract, aim)) continue
    if (contract.termsProtectedUntilWeek && ws.absoluteWeek < contract.termsProtectedUntilWeek)
      continue
    if (contract.terms.taxRateToGrantor <= config.taxRevisionMinRateForReduction) {
      // 下限まで下がった契約は、宗主を外す目標のときだけ対象になる (候補化の条件と同じ)。
      if (aim.kind !== 'eliminate_overlord_contract') continue
      const parent = contract.parentContractId
        ? ws.landContracts[contract.parentContractId]
        : undefined
      if (!parent || parent.rootAuthorityId) continue
      if (ws.landContractDefaultIndex.byContract[contract.id as string]) continue
    }
    const grantor = getLandContractGrantor(ws, cid)
    if (!grantor || grantor.kind !== 'polity') continue
    // v0.45.2: 同家の宗主には減税要求を起こさない (同家戦争防止ゲート)
    if (politiesShareOwnerHouse(ws, polityId, grantor.id)) continue
    if (!ws.polities[grantor.id]?.active) continue
    const target = toContractRevisionTarget(ws, contract, grantor.id)
    if (target) return target
  }
  return undefined
}

function findDemandTaxIncreaseTargetForProject(
  ws: WorldState,
  config: SimulationConfig,
  aim: Aim,
): ContractRevisionTarget | undefined {
  if (aim.owner.kind !== 'polity') return undefined
  const polityId = aim.owner.id
  for (const cid of ws.landContractIndex.byGranteePolity[polityId] ?? []) {
    const childContractId = ws.landContractIndex.byParent[cid]
    const child = childContractId ? ws.landContracts[childContractId] : undefined
    if (!child || !contractMatchesAimTarget(child, aim)) continue
    if (child.termsProtectedUntilWeek && ws.absoluteWeek < child.termsProtectedUntilWeek) continue
    // 上限に達した契約は、臣下を外す目標のときだけ対象になる。
    if (
      child.terms.taxRateToGrantor >= config.taxRevisionMaxRateForIncrease &&
      aim.kind !== 'eliminate_vassal_contract'
    )
      continue
    // v0.45.2: 同家の臣下には増税要求を起こさない (同家戦争防止ゲート)
    if (politiesShareOwnerHouse(ws, polityId, child.granteePolityId)) continue
    if (!ws.polities[child.granteePolityId]?.active) continue
    const target = toContractRevisionTarget(ws, child, child.granteePolityId)
    if (target) return target
  }
  return undefined
}

// --- advance_project completion ---

export function handleAdvanceProjectCompletionMut(
  ws: WorldState,
  config: SimulationConfig,
  projectId: ProjectId,
  outcome: TaskOutcomeKind,
): void {
  const project = ws.projects[projectId]
  if (!project || project.status !== 'active') return

  const progressGain =
    outcome === 'success'
      ? config.projectAdvanceProgressSuccess
      : outcome === 'partial'
        ? config.projectAdvanceProgressPartial
        : config.projectAdvanceProgressFailure

  // v0.55 §19: 建設・修繕 Project は建築資材費を smoothedPrice で算出し週次 budget から消費する。
  //   budgetPaymentScale = min(1, remaining / desiredWeeklyMaterialCost) で進捗を減衰させる (§19.5)。
  //   資材不足は smoothedPrice 上昇 → desired cost 増 → scale 低下、の一本の因果に統一 (§19.4 B3)。
  const materialReqs = getProjectMaterialRequirements(ws, project)
  if (
    materialReqs &&
    (project.kind === 'develop_holding' ||
      project.kind === 'develop_real_estate' ||
      project.kind === 'upgrade_owned_real_estate' ||
      project.kind === 'handle_crisis')
  ) {
    const baseUnits = computeProjectMaterialBaseUnits(ws, config, project)
    const marketKey = getProjectMarketKey(ws, project)
    let desiredCost = 0
    for (const u of baseUnits) {
      const ps = marketKey
        ? ws.marketResourcePrices[marketResourcePriceKey(marketKey, u.resource)]
        : undefined
      desiredCost += u.baseUnits * getSmoothedPriceOrBase(ps?.smoothedPrice, u.resource)
    }
    const budgetPaymentScale =
      desiredCost > 0 ? Math.min(1, project.budget.remaining / desiredCost) : 1
    const effectiveProgressGain = progressGain * budgetPaymentScale
    const newProgress = Math.min(project.progress + effectiveProgressGain, project.targetProgress)
    const actualCost = Math.min(desiredCost, project.budget.remaining)
    const newBudget: ProjectBudget = {
      ...project.budget,
      remaining: project.budget.remaining - actualCost,
      spent: project.budget.spent + actualCost,
    }
    ws.projects[projectId] = { ...project, progress: newProgress, budget: newBudget }
    return
  }

  const newProgress = Math.min(project.progress + progressGain, project.targetProgress)

  // 非材料 budget Project は従来の抽象 budget 消費を維持する:
  //   - acquire_real_estate: 購入であり建築資材を持たない
  //   - handle_crisis (非修繕: famine/plague/drought/unrest): 建築資材 profile が無い (§18.2 は
  //     war_damage/disrepair のみ材料化)。escrow budget が消費されず stuck になるのを防ぐ。
  //   develop_* は常に材料 profile を持つため上の材料経路で処理され、ここには到達しない。
  if (project.kind === 'acquire_real_estate' || project.kind === 'handle_crisis') {
    const expectedTasks = Math.max(
      1,
      Math.ceil(project.targetProgress / config.projectAdvanceProgressSuccess),
    )
    const consumption =
      project.budget.required / (expectedTasks * config.projectBudgetMarginMultiplier)
    const actualConsumption = Math.min(consumption, project.budget.remaining)
    const newBudget: ProjectBudget = {
      ...project.budget,
      remaining: project.budget.remaining - actualConsumption,
      spent: project.budget.spent + actualConsumption,
    }
    ws.projects[projectId] = { ...project, progress: newProgress, budget: newBudget }
    return
  }

  ws.projects[projectId] = { ...project, progress: newProgress }
}

// --- preparatory stage completion ---

export function handlePreparatoryStageCompletionMut(
  ws: WorldState,
  config: SimulationConfig,
  projectId: ProjectId,
  outcome: TaskOutcomeKind,
  emitEvent: (input: CreateSimEventInput) => void,
): void {
  const project = ws.projects[projectId]
  if (!project || project.status !== 'active') return

  if (outcome === 'success') {
    const updated = applyPreparatoryGainMut(project, config, 'full')
    const nextKey = getNextProjectStageKey(updated)
    if (nextKey) {
      const nextProject = { ...updated, currentStageKey: nextKey }
      delete nextProject.stageAttemptCount
      ws.projects[projectId] = nextProject
      // v0.65 Task 8: execute_seizure が prepare_argument (preparatory) を終えて
      //   execute_project (final) に入った瞬間が「押領準備完了」であり、この時点で
      //   SeizureProcess を生成する。Project 自体の完了 (progress>=targetProgress) を待つと、
      //   その間の advance_seizure task 完了ボーナス (Step 2) が反映先を持てなくなるため、
      //   ここが唯一の生成ポイントになる (projectOutcomeSystem 側には作らない)。
      if (nextProject.kind === 'execute_seizure' && nextKey === 'execute_project') {
        createSeizureProcessForExecuteSeizureMut(ws, config, nextProject, emitEvent)
      }
    } else {
      ws.projects[projectId] = updated
    }
  } else if (outcome === 'partial') {
    ws.projects[projectId] = applyPreparatoryGainMut(project, config, 'partial')
  } else {
    const newCount = (project.stageAttemptCount ?? 0) + 1
    if (newCount >= config.projectStageMaxAttempts) {
      ws.projects[projectId] = {
        ...project,
        status: 'failed',
        terminalReason: 'stage_attempts_exceeded',
      }
    } else {
      ws.projects[projectId] = { ...project, stageAttemptCount: newCount }
    }
  }
}

// v0.65 Task 8: execute_seizure Project が prepare_argument を終え execute_project に入った
//   瞬間に SeizureProcess を生成し、Project へ seizureProcessId を書き戻す。origin.kind が
//   'aim' でない (システム起源の execute_seizure が将来増える) 場合は aimId を確定できないため
//   no-op とする (現状 execute_seizure は必ず seize_holding aim 由来 — buildProjectFieldsForAim 参照)。
//   同一 holding に既に active な SeizureProcess があれば二重生成しない (防御的ガード)。
function createSeizureProcessForExecuteSeizureMut(
  ws: WorldState,
  config: SimulationConfig,
  project: ExecuteSeizureProject,
  emitEvent: (input: CreateSimEventInput) => void,
): void {
  if (project.seizureProcessId) return
  if (project.origin.kind !== 'aim') return

  const aggressorPolityId = project.owner.id
  const seizureInput = {
    holdingId: project.holdingId,
    aggressorPolityId,
    defenderPolityId: project.defenderPolityId,
  }
  // 準備中に土地の持ち主や格が変わってもう奪えない、別の押領が先に始まった、力関係が変わって
  // 期限内に奪いきれない、のいずれかなら押領を始めない。
  // v0.69: 押領の実体がない Project を走らせ続けないよう、その場で失敗させる。
  if (
    ws.seizureProcessIndex.byHolding[project.holdingId as string] ||
    !planSeizureTransfer(ws, seizureInput) ||
    !canSeizureSucceed(ws, config, seizureInput)
  ) {
    ws.projects[project.id] = {
      ...project,
      status: 'failed',
      terminalReason: 'target_unavailable',
    }
    const ownerNameKey = getOwnerNameKey(ws, project.owner)
    emitEvent({
      type: 'PROJECT_FAILED',
      importance: 'minor',
      messageKey: 'project.failed.target_unavailable',
      messageParams: {
        owner: nameParam(getOwnerNameRefForEmit(ws, project.owner).category, ownerNameKey),
        kind: project.kind,
      },
      entityRefs: [entityRef(project.owner.kind, project.owner.id, 'owner', ownerNameKey)],
    })
    return
  }
  const claimId = findActiveClaimForHolding(ws, project.holdingId, aggressorPolityId)

  const seizureProcessId = createSeizureProcessMut(
    ws,
    config,
    aggressorPolityId,
    project.defenderPolityId,
    project.holdingId,
    project.origin.aimId,
    project.id,
    ws.absoluteWeek,
    claimId,
  )

  ws.projects[project.id] = { ...project, seizureProcessId }

  const process = ws.seizureProcesses[seizureProcessId]
  if (process) {
    emitEvent(buildSeizureStartedInput(ws, process))
    const transitions = recordHostileActMut(ws, config, {
      kind: 'seizure_started',
      aggressorPolityId: process.aggressorPolityId,
      victimPolityId: process.defenderPolityId,
    })
    for (const tr of transitions) emitEvent(buildRelationTransitionInput(ws, tr))
  }
}

// v0.65 Task 8: advance_seizure task が成功したとき、SeizureProcess.aggressorProgress へ
//   ボーナスを加算する (§seizureProcessSystem の週次 progressRate 加算とは別の追加チャネル)。
//   同じ config.seizureBaseProgressPerTask を per-task ボーナスにも使うと、週次 rate の
//   ベースとして既に消費済みの定数を二重計上することになるため、専用の
//   config.seizureTaskCompletionBonus を用いる (Task 6/7 の報告で指摘された論点)。
//   ability は taskSelectors が advance_seizure の relevantAbility に command (生の能力値) を
//   割り当てていることに合わせ、getRoleScore の 'warCommand' ロール (command 0.6 加重, §
//   ROLE_WEIGHTS) を使う — rate 計算 (Task 6, 指導者の governance ロール) とは異なり実行者本人の
//   武断寄りロールを使う「指導者の戦略」対「実行者の戦術」の役割分担として意図的な差異。
export function applySeizureTaskCompletionBonusMut(
  ws: WorldState,
  config: SimulationConfig,
  project: Project,
  assigneePersonId: PersonId,
): void {
  if (project.kind !== 'execute_seizure') return
  if (!project.seizureProcessId) return

  const abilityFactor = abilityOutputFactor(
    getRoleScore(ws, assigneePersonId, 'warCommand'),
    config,
  )
  const bonus = config.seizureTaskCompletionBonus * abilityFactor
  updateSeizureProgressMut(ws, project.seizureProcessId, 'aggressor', bonus)
}

function applyPreparatoryGainMut(
  project: Project,
  config: SimulationConfig,
  level: 'full' | 'partial',
): Project {
  if (!isDiplomaticProjectKind(project.kind)) return project
  if (project.kind === 'respond_to_pressure') return project

  const lcp = project as LandClaimProject | ContractRevisionProject | SubjugationProject
  const prepGain =
    level === 'full'
      ? config.diplomaticProjectPreparationGainSuccess
      : config.diplomaticProjectPreparationGainPartial
  const levGain =
    level === 'full'
      ? config.diplomaticProjectLeverageGainSuccess
      : config.diplomaticProjectLeverageGainPartial
  const comGain =
    level === 'full'
      ? config.diplomaticProjectCommitmentGainSuccess
      : config.diplomaticProjectCommitmentGainPartial

  return {
    ...lcp,
    preparation: Math.min(lcp.preparation + prepGain, 100),
    leverage: Math.min(lcp.leverage + levGain, 100),
    commitment: Math.min(lcp.commitment + comGain, 100),
  }
}
