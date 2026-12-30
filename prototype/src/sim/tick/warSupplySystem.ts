import type { TickContext } from './context'
import type { WorldState } from '../types/world'
import type { WarId, CrisisId, PersonId, HoldingId, PolityId, ProvinceId } from '../types/ids'
import type { War, WarSideKey, WarSideSupplyState, WarSide } from '../types/war'
import type { Regiment } from '../types/regiment'
import type { EventEntityRef, EventMessageParams } from '../types/event'
import { createSimEvent } from './context'
import { entityRef } from '../types/event'
import { randomFloat } from '../rng/rng'
import {
  computeSupplyAccess,
  computeForageEfficiency,
  computeSupplyDemand,
  computeCavalryRatio,
  computeShortageBand,
  selectWarStaffForSide,
  getProvinceAveragePopUnrest,
  isFriendlyTerritory,
} from '../selectors/warSupplySelectors'
import {
  getWarGoalProvince,
  getWarSidePrimaryPolityActor,
  getWarSidePolityActors,
  isEligibleWarPerson,
} from '../selectors/warManeuverSelectors'
import { getRoleScore } from '../selectors/abilitySelectors'
import {
  getProvincePolityControlFromHoldings,
  getHoldingTerminalPolityId,
} from '../selectors/landContractSelectors'
import { updateWarSideMut } from '../mutations/warMutations'
import { destroyRegimentMut, updateRegimentMut } from '../mutations/regimentMutations'
import { clamp } from '../utils/math'
import type { HoldingImprovementKind } from '../types/holdingImprovement'
import { damageHoldingImprovementConditionMut } from '../mutations/holdingImprovementMutations'
import {
  adjustHoldingPopNeedSatisfactionMut,
  adjustHoldingPopUnrestMut,
} from '../mutations/popMutations'
import { createCrisisMut, setCrisisSeverityMut } from '../mutations/crisisMutations'
import type { CreateCrisisInput } from '../mutations/crisisMutations'
import { resolveCrisisHandlers, createHandleCrisisProjectMut } from './crisisSystem'
import { holdingNameParam } from '../selectors/nameRefSelectors'

const PLUNDER_PRIORITY_BY_HOLDING_KIND: Record<string, readonly HoldingImprovementKind[]> = {
  manor: ['storage_infrastructure', 'irrigation_infrastructure', 'transport_infrastructure'],
  city: [
    'storage_infrastructure',
    'market_infrastructure',
    'workshop_infrastructure',
    'transport_infrastructure',
  ],
}

// 係争 Province の holding のうち指定した国々の土地を、戦争目標の土地を先頭にして ID 順に返す。
function listSupplyTargetHoldings(
  state: WorldState,
  war: War,
  provinceId: ProvinceId,
  polityIds: readonly PolityId[],
): HoldingId[] {
  const goalHoldingIds = new Set<HoldingId>()
  for (const goal of war.warGoals) {
    if (goal.kind === 'popular_revolt_independence') {
      for (const id of goal.holdingIds) goalHoldingIds.add(id)
    } else if (goal.kind !== 'subjugate_polity') {
      goalHoldingIds.add(goal.holdingId)
    }
  }
  const targets = (state.provinces[provinceId]?.holdingIds ?? [])
    .filter((id) => {
      const terminal = getHoldingTerminalPolityId(state, id)
      return terminal !== undefined && polityIds.includes(terminal)
    })
    .sort()
  return [
    ...targets.filter((id) => goalHoldingIds.has(id)),
    ...targets.filter((id) => !goalHoldingIds.has(id)),
  ]
}

export function runWarSupplySystem(ctx: TickContext): TickContext {
  if (!ctx.config.warSupplyEnabled) return ctx
  if (!ctx.config.warEnabled) return ctx

  const config = ctx.config
  const absoluteWeek = ctx.state.absoluteWeek

  // Collect active war IDs (sorted for determinism)
  const activeWarIds = Object.keys(ctx.state.wars)
    .sort()
    .filter((id) => ctx.state.wars[id as WarId]?.status === 'active')
  if (activeWarIds.length === 0) return ctx

  // Clone-once mutable draft
  const ws: WorldState = {
    ...ctx.state,
    wars: { ...ctx.state.wars },
    regiments: { ...ctx.state.regiments },
    regimentIndex: {
      byOwner: { ...ctx.state.regimentIndex.byOwner },
      byWar: { ...ctx.state.regimentIndex.byWar },
    },
    crises: { ...ctx.state.crises },
    crisisIndex: {
      byHolding: { ...ctx.state.crisisIndex.byHolding },
      byProject: { ...ctx.state.crisisIndex.byProject },
    },
    projects: { ...ctx.state.projects },
    projectIndex: {
      byOwner: { ...ctx.state.projectIndex.byOwner },
      byAim: { ...ctx.state.projectIndex.byAim },
      byParentProject: { ...ctx.state.projectIndex.byParentProject },
      byCreatorPerson: { ...ctx.state.projectIndex.byCreatorPerson },
      bySupervisorPerson: { ...ctx.state.projectIndex.bySupervisorPerson },
      byRelatedEntity: { ...ctx.state.projectIndex.byRelatedEntity },
    },
    holdingImprovements: { ...ctx.state.holdingImprovements },
    holdingImprovementIndex: {
      byHolding: { ...ctx.state.holdingImprovementIndex.byHolding },
    },
    popGroups: { ...ctx.state.popGroups },
    popIndex: {
      byHolding: { ...ctx.state.popIndex.byHolding },
    },
  }
  let next: TickContext = { ...ctx, state: ws }

  for (const idStr of activeWarIds) {
    const wid = idStr as WarId
    if (ws.wars[wid]?.status !== 'active') continue

    for (const sideKey of ['attacker', 'defender'] as WarSideKey[]) {
      // 防御側は、この週に決まった攻撃側の参謀を避けて選ぶため、side ごとに読み直す。
      const war: War | undefined = ws.wars[wid]
      if (!war) continue
      const side: WarSide = sideKey === 'attacker' ? war.attacker : war.defender
      const enemySide: WarSide = sideKey === 'attacker' ? war.defender : war.attacker
      const primaryPolityId = getWarSidePrimaryPolityActor(war, sideKey)
      if (primaryPolityId === undefined) continue
      const sidePolityIds = getWarSidePolityActors(war, sideKey)

      // 1. Staff lazy refresh (strategist / quartermaster)
      // v0.69: 複数の国に縁のある人物が両軍の参謀や指揮官を兼ねないよう、敵軍で役目を持つ人物は
      //   選ばず、総大将や指揮官の交代で後から重なった場合は毎週ここで外して選び直す。
      const unavailable = new Set<string>(enemySide.commanderPersonIds)
      for (const id of [
        enemySide.captainGeneralPersonId,
        enemySide.strategistPersonId,
        enemySide.quartermasterPersonId,
        side.captainGeneralPersonId,
      ]) {
        if (id !== undefined) unavailable.add(id)
      }
      const canKeep = (id: PersonId): boolean => isEligibleWarPerson(ws, id) && !unavailable.has(id)

      let strategistId = side.strategistPersonId
      if (strategistId !== undefined && !canKeep(strategistId)) strategistId = undefined
      let quartermasterId = side.quartermasterPersonId
      if (quartermasterId !== undefined && !canKeep(quartermasterId)) quartermasterId = undefined
      if (strategistId === undefined) {
        strategistId = selectWarStaffForSide(
          ws,
          config,
          sidePolityIds,
          'strategy',
          side.captainGeneralPersonId,
          quartermasterId !== undefined ? new Set([...unavailable, quartermasterId]) : unavailable,
        )
      }
      if (quartermasterId === undefined) {
        quartermasterId = selectWarStaffForSide(
          ws,
          config,
          sidePolityIds,
          'stewardship',
          side.captainGeneralPersonId,
          strategistId !== undefined ? new Set([...unavailable, strategistId]) : unavailable,
        )
      }
      if (
        (strategistId === undefined && side.strategistPersonId !== undefined) ||
        (quartermasterId === undefined && side.quartermasterPersonId !== undefined)
      ) {
        // 後任がいなければ空席にする (下の patch は決まった人物しか書かないので、先に消す)。
        const vacated: WarSide = { ...side }
        if (strategistId === undefined) delete vacated.strategistPersonId
        if (quartermasterId === undefined) delete vacated.quartermasterPersonId
        ws.wars[wid] = { ...war, [sideKey]: vacated }
      }

      // 2. Province resolution
      const provinceId = getWarGoalProvince(ws, war)
      const prevState = side.supplyState

      // Get previous values (or defaults for first tick)
      const prevSupplyPressure = prevState?.supplyPressure ?? 0
      const prevLocalHostility = prevState?.localHostility ?? 0
      const prevPlunderPressure = prevState?.plunderPressure ?? 0

      if (provinceId === undefined) {
        // No province → decay only
        const nextSupplyPressure = Math.max(
          0,
          prevSupplyPressure - config.warSupplyPressureDecayPerWeek,
        )
        const nextLocalHostility = clamp(
          prevLocalHostility - config.warSupplyLocalHostilityDecayPerWeek,
          0,
          100,
        )
        const nextPlunderPressure = Math.max(
          0,
          prevPlunderPressure - config.warSupplyPlunderPressureDecayPerWeek,
        )
        const newState: WarSideSupplyState = {
          supplyAccess: prevState?.supplyAccess ?? 0,
          supplyPressure: nextSupplyPressure,
          forageEfficiency: prevState?.forageEfficiency ?? 0,
          localHostility: nextLocalHostility,
          plunderPressure: nextPlunderPressure,
        }
        const sidePatch: Partial<WarSide> = {
          supplyState: newState,
          ...(strategistId !== undefined ? { strategistPersonId: strategistId } : {}),
          ...(quartermasterId !== undefined ? { quartermasterPersonId: quartermasterId } : {}),
        }
        updateWarSideMut(ws, wid, sideKey, sidePatch)
        continue
      }

      // 3. Regiment collection
      const warRegimentIds = ws.regimentIndex.byWar[wid] ?? []
      const sideRegiments: Regiment[] = []
      for (const rid of warRegimentIds) {
        const r = ws.regiments[rid]
        if (!r || r.status !== 'active' || r.currentSide !== sideKey) continue
        sideRegiments.push(r)
      }

      const supplyDemand = computeSupplyDemand(sideRegiments, config)
      if (supplyDemand <= 0) {
        // No demand → decay only
        const nextSupplyPressure = Math.max(
          0,
          prevSupplyPressure - config.warSupplyPressureDecayPerWeek,
        )
        const nextLocalHostility = clamp(
          prevLocalHostility - config.warSupplyLocalHostilityDecayPerWeek,
          0,
          100,
        )
        const nextPlunderPressure = Math.max(
          0,
          prevPlunderPressure - config.warSupplyPlunderPressureDecayPerWeek,
        )
        const newState: WarSideSupplyState = {
          supplyAccess: prevState?.supplyAccess ?? 0,
          supplyPressure: nextSupplyPressure,
          forageEfficiency: prevState?.forageEfficiency ?? 0,
          localHostility: nextLocalHostility,
          plunderPressure: nextPlunderPressure,
        }
        const sidePatch: Partial<WarSide> = {
          supplyState: newState,
          ...(strategistId !== undefined ? { strategistPersonId: strategistId } : {}),
          ...(quartermasterId !== undefined ? { quartermasterPersonId: quartermasterId } : {}),
        }
        updateWarSideMut(ws, wid, sideKey, sidePatch)
        continue
      }

      // 4. Staff scores (absent → captainGeneral fallback × 0.75)
      const cgId = side.captainGeneralPersonId
      const cgCommand = cgId !== undefined ? getRoleScore(ws, cgId, 'warCommand') : 0

      let qmScore: number
      if (quartermasterId !== undefined) {
        qmScore = getRoleScore(ws, quartermasterId, 'stewardship')
      } else if (cgId !== undefined) {
        qmScore = getRoleScore(ws, cgId, 'stewardship') * config.warSupplyStaffAbsentScoreMultiplier
      } else {
        qmScore = 0
      }

      let stratScore: number
      if (strategistId !== undefined) {
        stratScore = getRoleScore(ws, strategistId, 'strategy')
      } else if (cgId !== undefined) {
        stratScore = getRoleScore(ws, cgId, 'strategy') * config.warSupplyStaffAbsentScoreMultiplier
      } else {
        stratScore = 0
      }

      // 5. supplyAccess (recomputed)
      const supplyAccess = computeSupplyAccess(
        ws,
        config,
        provinceId,
        prevLocalHostility,
        qmScore,
        stratScore,
        sidePolityIds,
      )

      // 6. forageEfficiency (recomputed)
      const cavalryRatio = computeCavalryRatio(sideRegiments)
      const forageEfficiency = computeForageEfficiency(
        ws,
        config,
        provinceId,
        prevLocalHostility,
        qmScore,
        stratScore,
        cgCommand,
        cavalryRatio,
        sidePolityIds,
      )

      // 7. supplyPressure update (accumulator, uses prev localHostility)
      // v0.70: 需要は兵力 100 = 1 の単位なので、供給側 (0..200 程度の指数) を養える兵力の単位へ換算して
      //   から比べる。換算しないと供給が常に桁違いに多く、不足が一度も起きない。
      const supplyCapacity = supplyAccess * forageEfficiency * config.warSupplyCapacityPerAccess
      const pressureGain =
        Math.max(0, supplyDemand - supplyCapacity) * config.warSupplyPressureGainFactor
      let supplyRelief = 0 // Phase 4 will add plunder/requisition relief
      const nextSupplyPressure = Math.max(
        0,
        prevSupplyPressure -
          config.warSupplyPressureDecayPerWeek +
          pressureGain +
          prevLocalHostility * config.warSupplyLocalHostilityToPressureFactor -
          supplyRelief,
      )

      // 8. localHostility update (accumulator, uses THIS week's supplyPressure)
      const friendly = isFriendlyTerritory(ws, provinceId, sidePolityIds)
      const polityControl = getProvincePolityControlFromHoldings(ws, provinceId)
      const avgPopUnrest = getProvinceAveragePopUnrest(ws, provinceId)

      const enemyTerritoryHostilityGain = friendly ? 0 : 2.0
      const friendlyTerritoryReduction = friendly ? 1.5 : 0
      const polityControlReduction = (polityControl / 100) * 1.0
      const qmDiscipline = (qmScore / 100) * config.warSupplyQuartermasterDisciplineFactor
      const cgDiscipline = (cgCommand / 100) * config.warSupplyCaptainGeneralDisciplineFactor

      const hostilityGain =
        nextSupplyPressure * config.warSupplyPressureToHostilityFactor +
        enemyTerritoryHostilityGain +
        avgPopUnrest * config.warSupplyPopUnrestToHostilityFactor -
        friendlyTerritoryReduction -
        polityControlReduction -
        qmDiscipline -
        cgDiscipline

      let harshRequisitionHostilityGain = 0 // Phase 4
      let plunderHostilityGain = 0 // Phase 4
      const nextLocalHostility = clamp(
        prevLocalHostility -
          config.warSupplyLocalHostilityDecayPerWeek +
          hostilityGain +
          harshRequisitionHostilityGain +
          plunderHostilityGain,
        0,
        100,
      )

      // 9. plunderPressure update (accumulator, uses THIS week's supplyPressure and localHostility)
      const commandDisciplinePenalty = Math.max(
        0,
        config.warSupplyCommandDisciplineBase -
          (cgCommand / 100) * config.warSupplyCaptainGeneralDisciplineFactor -
          (qmScore / 100) * config.warSupplyQuartermasterDisciplineFactor,
      )
      const enemyTerritoryPlunderGain = friendly ? 0 : 1.0
      let plunderRelief = 0 // Phase 4
      const requisitionRelief = 0 // Phase 4

      const nextPlunderPressure = Math.max(
        0,
        prevPlunderPressure -
          config.warSupplyPlunderPressureDecayPerWeek +
          nextSupplyPressure * config.warSupplyPressureToPlunderFactor +
          nextLocalHostility * config.warSupplyHostilityToPlunderFactor +
          commandDisciplinePenalty +
          enemyTerritoryPlunderGain -
          plunderRelief -
          requisitionRelief,
      )

      // 10. Shortage band
      const band = computeShortageBand(nextSupplyPressure, config)

      // 11. Regiment attrition
      const orgDamage = config.warSupplyOrganizationDamageByBand[band]
      const moraleDamage = config.warSupplyMoraleDamageByBand[band]
      const strengthDamage = config.warSupplyStrengthDamageByBand[band]

      let totalStrengthDamage = 0
      let collapsedCount = 0

      if (band !== 'none') {
        for (const r of sideRegiments) {
          const rid = r.id
          const cavMult = r.troopKind === 'cavalry' ? config.cavalrySupplyAttritionMultiplier : 1
          const actualStrDmg = strengthDamage * cavMult
          const nextOrg = clamp(r.organization - orgDamage, 0, r.maxOrganization)
          const nextMorale = clamp(r.morale - moraleDamage, 0, r.maxMorale)
          const nextStrength = clamp(r.strength - actualStrDmg, 0, r.maxStrength)
          totalStrengthDamage += actualStrDmg

          updateRegimentMut(ws, rid, {
            organization: nextOrg,
            morale: nextMorale,
            strength: nextStrength,
          })
        }
      }

      // 12. Collapse risk (catastrophic only)
      if (band === 'catastrophic') {
        const pressureExcess = nextSupplyPressure - config.warSupplyPressureCatastrophicThreshold
        const collapseChance =
          config.warSupplyCatastrophicCollapseChanceBase +
          pressureExcess * config.warSupplyCatastrophicCollapsePressureFactor

        for (const r of sideRegiments) {
          if (r.status !== 'active') continue
          const rid = r.id
          const { value: roll, rng: nextRng } = randomFloat(next.rng)
          next = { ...next, rng: nextRng }
          if (roll < collapseChance) {
            destroyRegimentMut(ws, rid, absoluteWeek)
            collapsedCount++
          }
        }
      }

      // v0.70: 略奪は敵側の土地だけ、徴発は敵側の土地を優先し、無ければ自陣営の土地で行う。
      //   どちらも戦争目標の土地が先。無関係な国の土地には手を出さない。
      const plunderTargets = listSupplyTargetHoldings(
        ws,
        war,
        provinceId,
        getWarSidePolityActors(war, sideKey === 'attacker' ? 'defender' : 'attacker'),
      )
      const requisitionTargets =
        plunderTargets.length > 0
          ? plunderTargets
          : listSupplyTargetHoldings(ws, war, provinceId, sidePolityIds)

      // 12.5. Normal foraging condition damage (silent, primary holding only per §7.3)
      if (supplyDemand > 0 && provinceId !== undefined) {
        const primaryHoldingId = requisitionTargets[0]
        if (primaryHoldingId !== undefined) {
          const conditionDrop =
            config.supplyForageConditionDrop *
            (nextSupplyPressure / 100) *
            (supplyDemand / 10) *
            (1 - qmScore / 200)
          if (conditionDrop > 0.5) {
            damageHoldingImprovementConditionMut(ws, primaryHoldingId, conditionDrop, [
              'storage_infrastructure',
            ])
          }
        }
      }

      // 12.6. Harsh requisition judgment
      if (nextSupplyPressure >= config.warSupplyHarshRequisitionPressureThreshold) {
        const harshChance =
          (nextSupplyPressure - config.warSupplyHarshRequisitionPressureThreshold) *
          config.warSupplyHarshRequisitionChanceFactor
        const { value: harshRoll, rng: harshRng } = randomFloat(next.rng)
        next = { ...next, rng: harshRng }
        if (harshRoll < harshChance) {
          const provinceHoldings = requisitionTargets
          const targetHoldingId = provinceHoldings[0]
          if (targetHoldingId !== undefined) {
            const harshDrop = config.supplyHarshRequisitionConditionDrop
            damageHoldingImprovementConditionMut(ws, targetHoldingId, harshDrop, [
              'storage_infrastructure',
            ])
            adjustHoldingPopNeedSatisfactionMut(
              ws,
              targetHoldingId,
              -config.warSupplyHarshRequisitionPopWealthDamage,
            )
            adjustHoldingPopUnrestMut(
              ws,
              targetHoldingId,
              config.warSupplyHarshRequisitionPopUnrestGain,
            )
            harshRequisitionHostilityGain = config.warSupplyHarshRequisitionHostilityGain
            supplyRelief += config.warSupplyHarshRequisitionSupplyRelief

            // Spillover
            const { value: spilloverRoll, rng: spilloverRng } = randomFloat(next.rng)
            next = { ...next, rng: spilloverRng }
            if (spilloverRoll < config.warSupplyHarshRequisitionSpilloverChance) {
              const otherHoldings = provinceHoldings.filter((h) => h !== targetHoldingId)
              if (otherHoldings.length > 0) {
                const spilloverTarget = otherHoldings[0]!
                const spilloverDrop = harshDrop * config.supplySpilloverDamageMultiplier
                damageHoldingImprovementConditionMut(ws, spilloverTarget, spilloverDrop, [
                  'storage_infrastructure',
                ])
                adjustHoldingPopNeedSatisfactionMut(
                  ws,
                  spilloverTarget,
                  -config.warSupplyHarshRequisitionPopWealthDamage,
                )
                adjustHoldingPopUnrestMut(
                  ws,
                  spilloverTarget,
                  config.warSupplyHarshRequisitionPopUnrestGain,
                )
              }
            }

            // Emit SUPPLY_HARSH_REQUISITION event
            const { event: harshEvent, ctx: harshCtx } = createSimEvent(next, {
              type: 'SUPPLY_HARSH_REQUISITION',
              importance: 'normal',
              messageKey: 'supply.harsh_requisition',
              messageParams: {
                warId: war.id,
                side: sideKey,
                holding: holdingNameParam(ws, targetHoldingId),
                conditionDrop: harshDrop,
                wealthDelta: -config.warSupplyHarshRequisitionPopWealthDamage,
                unrestDelta: config.warSupplyHarshRequisitionPopUnrestGain,
                supplyPressureReduction: config.warSupplyHarshRequisitionSupplyRelief,
              },
              entityRefs: [
                entityRef('war', war.id, 'war'),
                entityRef('holding', targetHoldingId),
                entityRef('polity', primaryPolityId, sideKey),
              ],
            })
            next = { ...harshCtx, events: [...harshCtx.events, harshEvent] }
          }
        }
      }

      // 12.7. Plunder judgment
      if (nextPlunderPressure >= config.warSupplyPlunderPressureThreshold) {
        const plunderChance =
          (nextPlunderPressure - config.warSupplyPlunderPressureThreshold) *
          config.warSupplyPlunderChanceFactor
        const { value: plunderRoll, rng: plunderRng } = randomFloat(next.rng)
        next = { ...next, rng: plunderRng }
        if (plunderRoll < plunderChance) {
          const provinceHoldings = plunderTargets
          const targetHoldingId = provinceHoldings[0]
          if (targetHoldingId !== undefined) {
            const targetHolding = ws.holdings[targetHoldingId]
            const targetKinds = PLUNDER_PRIORITY_BY_HOLDING_KIND[targetHolding?.kind ?? ''] ?? []
            const plunderDrop = config.supplyPlunderConditionDrop
            damageHoldingImprovementConditionMut(ws, targetHoldingId, plunderDrop, targetKinds)
            adjustHoldingPopNeedSatisfactionMut(
              ws,
              targetHoldingId,
              -config.warSupplyPlunderPopWealthDamage,
            )
            adjustHoldingPopUnrestMut(ws, targetHoldingId, config.warSupplyPlunderPopUnrestGain)
            plunderHostilityGain = config.warSupplyPlunderHostilityGain
            supplyRelief += config.warSupplyPlunderSupplyRelief
            plunderRelief = config.warSupplyPlunderPressureRelief

            // Crisis: check existing war_damage, update or create
            const existingCrisisIds = ws.crisisIndex.byHolding[targetHoldingId as string] ?? []
            let existingWarDamage: CrisisId | undefined
            for (const cid of existingCrisisIds) {
              const c = ws.crises[cid]
              if (c && c.kind === 'war_damage' && c.status === 'active') {
                existingWarDamage = cid
                break
              }
            }
            if (existingWarDamage) {
              const existingCrisis = ws.crises[existingWarDamage]
              if (existingCrisis) {
                const newSeverity = Math.min(
                  100,
                  existingCrisis.severity + config.crisisInitialSeverityByKind.war_damage,
                )
                setCrisisSeverityMut(ws, existingWarDamage, newSeverity)
                ws.crises[existingWarDamage] = {
                  ...ws.crises[existingWarDamage]!,
                  deadlineWeek: absoluteWeek + config.crisisDeadlineWeeksByKind.war_damage,
                }
              }
            } else {
              const ownerPolityId = getHoldingTerminalPolityId(ws, targetHoldingId)
              if (ownerPolityId) {
                const crisisInput: CreateCrisisInput = {
                  kind: 'war_damage',
                  holdingId: targetHoldingId,
                  severity: config.crisisInitialSeverityByKind.war_damage,
                  createdWeek: absoluteWeek,
                  deadlineWeek: absoluteWeek + config.crisisDeadlineWeeksByKind.war_damage,
                  status: 'active',
                  reasonIds: [],
                }
                const crisis = createCrisisMut(ws, crisisInput)
                const handlers = resolveCrisisHandlers(ws, config, targetHoldingId, ownerPolityId)
                if (handlers) {
                  createHandleCrisisProjectMut(
                    ws,
                    config,
                    crisis,
                    ownerPolityId,
                    handlers.creatorId,
                    handlers.supervisorId,
                    absoluteWeek,
                  )
                }
                const { event: crisisEvt, ctx: crisisCtx } = createSimEvent(next, {
                  type: 'CRISIS_CREATED',
                  importance: 'minor',
                  messageKey: 'crisis.created',
                  messageParams: {
                    crisisKind: 'war_damage',
                    holding: holdingNameParam(ws, targetHoldingId),
                  },
                  entityRefs: [entityRef('holding', targetHoldingId, 'holding')],
                })
                next = { ...crisisCtx, events: [...crisisCtx.events, crisisEvt] }
              }
            }

            // Spillover
            const spilloverBaseChance =
              config.warSupplyPlunderSpilloverBaseChance +
              nextPlunderPressure * config.warSupplyPlunderSpilloverPressureFactor
            const maxSpillover = config.warSupplyMaxSpilloverHoldings
            const damagedHoldings = new Set([targetHoldingId])
            for (let i = 0; i < maxSpillover; i++) {
              const remaining = provinceHoldings.filter((h) => !damagedHoldings.has(h))
              if (remaining.length === 0) break
              const { value: spillRoll, rng: spillRng } = randomFloat(next.rng)
              next = { ...next, rng: spillRng }
              if (spillRoll < spilloverBaseChance) {
                const spilloverTarget = remaining[0]!
                damagedHoldings.add(spilloverTarget)
                const spilloverDrop = plunderDrop * config.supplySpilloverDamageMultiplier
                damageHoldingImprovementConditionMut(
                  ws,
                  spilloverTarget,
                  spilloverDrop,
                  targetKinds,
                )
                adjustHoldingPopNeedSatisfactionMut(
                  ws,
                  spilloverTarget,
                  -config.warSupplyPlunderPopWealthDamage,
                )
                adjustHoldingPopUnrestMut(ws, spilloverTarget, config.warSupplyPlunderPopUnrestGain)
              }
            }

            const damagedKinds = [
              ...new Set(
                (ws.holdingImprovementIndex.byHolding[targetHoldingId] ?? [])
                  .map((id) => ws.holdingImprovements[id]?.kind)
                  .filter((k) => k !== undefined && targetKinds.includes(k)),
              ),
            ].sort()

            // Emit SUPPLY_PLUNDER event
            const { event: plunderEvent, ctx: plunderCtx } = createSimEvent(next, {
              type: 'SUPPLY_PLUNDER',
              importance: 'major',
              messageKey: damagedKinds.length > 0 ? 'supply.plunder' : 'supply.plunder_goods',
              messageParams: {
                warId: war.id,
                side: sideKey,
                holding: holdingNameParam(ws, targetHoldingId),
                damagedKinds: damagedKinds.join(', '),
                conditionDrop: plunderDrop,
                wealthDelta: -config.warSupplyPlunderPopWealthDamage,
                unrestDelta: config.warSupplyPlunderPopUnrestGain,
                supplyPressureReduction: config.warSupplyPlunderSupplyRelief,
              },
              entityRefs: [
                entityRef('war', war.id, 'war'),
                entityRef('holding', targetHoldingId),
                entityRef('polity', primaryPolityId, sideKey),
              ],
            })
            next = { ...plunderCtx, events: [...plunderCtx.events, plunderEvent] }
          }
        }
      }

      // 13. SUPPLY_ATTRITION event (only for significant attrition)
      if (
        totalStrengthDamage >= config.warSupplyAttritionEventStrengthThreshold ||
        collapsedCount > 0
      ) {
        const messageParams: EventMessageParams = {
          warId: war.id,
          side: sideKey,
          supplyPressure: Math.round(nextSupplyPressure),
          strengthDamage: Math.round(totalStrengthDamage),
          organizationDamage: orgDamage,
          moraleDamage,
          collapsedRegimentCount: collapsedCount,
        }
        const refs: EventEntityRef[] = [
          entityRef('war', war.id, 'war'),
          entityRef('polity', primaryPolityId, sideKey),
        ]
        const importance = collapsedCount > 0 ? 'major' : 'normal'
        const { event, ctx: eventCtx } = createSimEvent(next, {
          type: 'SUPPLY_ATTRITION',
          importance,
          messageKey: 'supply.attrition',
          messageParams,
          entityRefs: refs,
        })
        next = { ...eventCtx, events: [...eventCtx.events, event] }
      }

      // 14. Retroactive adjustments: apply relief/hostility from requisition/plunder
      const finalSupplyPressure = Math.max(0, nextSupplyPressure - supplyRelief)
      const finalLocalHostility = clamp(
        nextLocalHostility + harshRequisitionHostilityGain + plunderHostilityGain,
        0,
        100,
      )
      const finalPlunderPressure = Math.max(0, nextPlunderPressure - plunderRelief)

      const newState: WarSideSupplyState = {
        supplyAccess,
        supplyPressure: finalSupplyPressure,
        forageEfficiency,
        localHostility: finalLocalHostility,
        plunderPressure: finalPlunderPressure,
      }
      const sideObj = sideKey === 'attacker' ? ws.wars[wid].attacker : ws.wars[wid].defender
      const updatedSide: WarSide = { ...sideObj, supplyState: newState }
      if (strategistId !== undefined) {
        updatedSide.strategistPersonId = strategistId
      } else {
        delete updatedSide.strategistPersonId
      }
      if (quartermasterId !== undefined) {
        updatedSide.quartermasterPersonId = quartermasterId
      } else {
        delete updatedSide.quartermasterPersonId
      }
      const warObj: War = ws.wars[wid]
      ws.wars[wid] = {
        ...warObj,
        [sideKey === 'attacker' ? 'attacker' : 'defender']: updatedSide,
      }
    }
  }

  return { ...next, state: ws }
}
