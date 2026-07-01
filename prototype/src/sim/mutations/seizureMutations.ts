import type { WorldState } from '../types/world'
import type { SimulationConfig } from '../config/defaultConfig'
import type { PolityId, HoldingId, AimId, ProjectId, ClaimId, SeizureProcessId } from '../types/ids'
import { createSeizureProcessId } from '../types/ids'
import type { SeizureProcess, SeizureProcessStatus } from '../types/seizureProcess'
import { calcPolityMilitaryPower } from '../selectors/militarySelectors'
import { getPolityLeader } from '../selectors/officeSelectors'
import { getRoleScore, abilityOutputFactor } from '../selectors/abilitySelectors'
import { getProvinceHoldings } from '../selectors/landContractSelectors'
import { planLandContractTransfer, applyLandContractTransferPlan } from './landContractMutations'
import { createClaimFromLostTerritoryMut } from './claimMutations'
import { cancelEnforceProjectMut } from './projectMutations'
import { WEEKS_PER_YEAR } from '../utils/timeUtils'

// v0.65 押領 (SeizureProcess): 他 Polity 領有の Holding を武力・策謀で奪取しようとする進行中
// プロセスの生成・進捗更新・成否処理。index は active/terminal を問わず保持する
// (claimIndex と同様、cleanup は将来 task の責務)。realEstateSeizureMutations.ts をテンプレートとした。

function pushIdx(slot: SeizureProcessId[] | undefined, id: SeizureProcessId): SeizureProcessId[] {
  return slot ? [...slot, id] : [id]
}

function removeFromArrayIdx(
  record: Record<string, SeizureProcessId[]>,
  key: string,
  id: SeizureProcessId,
): void {
  const slot = record[key]
  if (!slot) return
  const filtered = slot.filter((x) => (x as string) !== (id as string))
  if (filtered.length > 0) {
    record[key] = filtered
  } else {
    delete record[key]
  }
}

function addToSeizureIndex(draft: WorldState, process: SeizureProcess): void {
  const idx = draft.seizureProcessIndex
  idx.byHolding[process.holdingId as string] = process.id
  const aggKey = process.aggressorPolityId as string
  idx.byAggressor[aggKey] = pushIdx(idx.byAggressor[aggKey], process.id)
  const defKey = process.defenderPolityId as string
  idx.byDefender[defKey] = pushIdx(idx.byDefender[defKey], process.id)
}

// terminal 化した SeizureProcess を全 index から除去する。goalSelectors の
// `state.seizureProcessIndex.byHolding[h.id]` ガードは active な押領のみを排除する意図なので、
// 終結後は速やかに index から外し、同じ holding への新規 seize_holding aim を再度許可する。
function removeFromSeizureIndex(draft: WorldState, process: SeizureProcess): void {
  const idx = draft.seizureProcessIndex
  if (idx.byHolding[process.holdingId as string] === process.id) {
    delete idx.byHolding[process.holdingId as string]
  }
  removeFromArrayIdx(idx.byAggressor, process.aggressorPolityId, process.id)
  removeFromArrayIdx(idx.byDefender, process.defenderPolityId, process.id)
}

// aggressor が押領対象 Holding と同一 Province 内に、別の terminal Holding を既に保有しているか
// (地理的一体化・補給線ボーナス。goalSelectors の seize_holding 候補スコアと同じ着眼点)。
function hasAggressorAdjacentHolding(
  state: WorldState,
  holdingId: HoldingId,
  aggressorPolityId: PolityId,
): boolean {
  const holding = state.holdings[holdingId]
  if (!holding) return false
  const siblings = getProvinceHoldings(state, holding.provinceId)
  return siblings.some(
    (h) => h.id !== holdingId && state.holdingTerminalPolityCache[h.id] === aggressorPolityId,
  )
}

// SeizureProcess を生成する。aggressorProgress/defenderProgress は 0 始まり、progressRate は
// 生成時点の軍事力比・指導者の統治能力・請求権 (Claim) の有無・隣接 Holding の有無から決定する
// (§2.7)。以後の週次進行は seizureProcessSystem (後続タスク) が rate を積み上げる。
export function createSeizureProcessMut(
  draft: WorldState,
  config: SimulationConfig,
  aggressorPolityId: PolityId,
  defenderPolityId: PolityId,
  holdingId: HoldingId,
  aimId: AimId,
  aggressorProjectId: ProjectId,
  absoluteWeek: number,
  claimId?: ClaimId,
): SeizureProcessId {
  const id = createSeizureProcessId(draft.nextSeizureProcessId++)

  const aggressorPower = calcPolityMilitaryPower(draft, config, aggressorPolityId)
  const defenderPower = calcPolityMilitaryPower(draft, config, defenderPolityId)
  const totalPower = aggressorPower + defenderPower
  // -1 (defender 圧倒) .. +1 (aggressor 圧倒) の軍事力優位度。
  const powerEdge = totalPower > 0 ? (aggressorPower - defenderPower) / totalPower : 0

  const aggressorLeaderId = getPolityLeader(draft, aggressorPolityId)
  const aggressorAbilityFactor = aggressorLeaderId
    ? abilityOutputFactor(getRoleScore(draft, aggressorLeaderId, 'governance'), config)
    : 1
  const defenderLeaderId = getPolityLeader(draft, defenderPolityId)
  const defenderAbilityFactor = defenderLeaderId
    ? abilityOutputFactor(getRoleScore(draft, defenderLeaderId, 'governance'), config)
    : 1

  let aggressorProgressRate =
    config.seizureBaseProgressPerTask *
    (1 + powerEdge * config.seizureMilitaryPowerWeight) *
    (1 + (aggressorAbilityFactor - 1) * config.seizureAbilityWeight)
  let defenderProgressRate =
    config.seizureBaseProgressPerTask *
    (1 - powerEdge * config.seizureMilitaryPowerWeight) *
    (1 + (defenderAbilityFactor - 1) * config.seizureAbilityWeight)

  // Claim 保有 (過去にこの Holding を失った請求権) は aggressor の押領を正当化し勢いを増す。
  if (claimId) aggressorProgressRate *= config.seizureClaimBonus
  // 同一 Province 内に既存拠点があれば補給線ボーナス。
  if (hasAggressorAdjacentHolding(draft, holdingId, aggressorPolityId)) {
    aggressorProgressRate *= config.seizureAdjacentHoldingBonus
  }

  // 軍事的に絶望的な側でも最低限の進行は保証する (rate 0 化による永久膠着を避ける)。
  aggressorProgressRate = Math.max(0.5, aggressorProgressRate)
  defenderProgressRate = Math.max(0.5, defenderProgressRate)

  const process: SeizureProcess = {
    id,
    holdingId,
    aggressorPolityId,
    defenderPolityId,
    status: 'active',
    aggressorProgress: 0,
    defenderProgress: 0,
    aggressorProgressRate,
    defenderProgressRate,
    startedWeek: absoluteWeek,
    deadlineWeek: absoluteWeek + config.seizureDeadlineWeeks,
    aggressorProjectId,
    ...(claimId ? { claimId } : {}),
    aimId,
  }
  draft.seizureProcesses[id] = process
  addToSeizureIndex(draft, process)
  return id
}

export function updateSeizureProgressMut(
  draft: WorldState,
  seizureProcessId: SeizureProcessId,
  side: 'aggressor' | 'defender',
  amount: number,
): void {
  const process = draft.seizureProcesses[seizureProcessId]
  if (!process || process.status !== 'active') return
  if (side === 'aggressor') {
    draft.seizureProcesses[seizureProcessId] = {
      ...process,
      aggressorProgress: process.aggressorProgress + amount,
    }
  } else {
    draft.seizureProcesses[seizureProcessId] = {
      ...process,
      defenderProgress: process.defenderProgress + amount,
    }
  }
}

function isTerminalSeizureStatus(status: SeizureProcessStatus): boolean {
  return status === 'succeeded' || status === 'failed' || status === 'cancelled'
}

// 押領成立: aggressor へ LandContract を移転し、defender に喪失領地の Claim を発行、
// 対象 Holding へ land_claim grace period を設定して両 Project を終了する。
// 生成した Claim の ID を返す (呼び出し側の system が CLAIM_CREATED event を発行するため。
// このファイルは Mut 専用でイベント発行自体は行わない — 呼び出し元の system の責務)。
export function resolveSeizureSuccessMut(
  draft: WorldState,
  config: SimulationConfig,
  seizureProcessId: SeizureProcessId,
  absoluteWeek: number,
): ClaimId | undefined {
  const process = draft.seizureProcesses[seizureProcessId]
  if (!process || isTerminalSeizureStatus(process.status)) return undefined

  const holding = draft.holdings[process.holdingId]
  if (holding) {
    // 適用可否・分岐判断は既存の「単一の真実」(planLandContractTransfer) に委譲する。
    // fromPolityId が実際のチェーン上 grantee と一致しない (holdingTerminalPolityCache が
    // resolve までの間にずれた) 場合は plan が not-ok になり得るが、その場合も Claim 発行・
    // Project 終了・SeizureProcess の成否確定は続行する (押領対決自体の勝敗と土地移転の
    // 機構的成否は独立に扱う)。
    const plan = planLandContractTransfer(draft, {
      holdingId: process.holdingId,
      fromPolityId: process.defenderPolityId,
      toPolityId: process.aggressorPolityId,
    })
    if (plan.ok && plan.value.kind !== 'noop') {
      const newState = applyLandContractTransferPlan(draft, plan.value, {
        holdingId: process.holdingId,
        toPolityId: process.aggressorPolityId,
        provinceId: holding.provinceId,
      })
      Object.assign(draft, newState)
    }
  }

  // defender へ喪失領地の請求権を発行 (§ claim.ts seizure_loss)。
  const claimId = createClaimFromLostTerritoryMut(
    draft,
    config,
    process.defenderPolityId,
    process.holdingId,
    { kind: 'seizure_loss', seizureProcessId },
    config.claimSeizureLossStrength,
    absoluteWeek,
  )

  // 移転後の Holding に land_claim grace period を設定し、即座の再押領/再請求を防ぐ
  // (既存の land_claim 外交劇解決 (cleanupTerminalDiplomacy.ts) と同一の config を流用)。
  const transferredHolding = draft.holdings[process.holdingId]
  if (transferredHolding) {
    draft.holdings[process.holdingId] = {
      ...transferredHolding,
      landClaimProtectedUntilWeek: absoluteWeek + config.landClaimGracePeriodYears * WEEKS_PER_YEAR,
    }
  }

  cancelEnforceProjectMut(draft, process.aggressorProjectId, 'obligation_terminal')
  if (process.defenderProjectId) {
    cancelEnforceProjectMut(draft, process.defenderProjectId, 'obligation_terminal')
  }

  removeFromSeizureIndex(draft, process)
  draft.seizureProcesses[seizureProcessId] = { ...process, status: 'succeeded' }
  return claimId
}

// 押領失敗: 両 Project を終了して SeizureProcess を failed 化する (領地移転・Claim発行なし)。
export function resolveSeizureFailureMut(
  draft: WorldState,
  seizureProcessId: SeizureProcessId,
): void {
  const process = draft.seizureProcesses[seizureProcessId]
  if (!process || isTerminalSeizureStatus(process.status)) return

  cancelEnforceProjectMut(draft, process.aggressorProjectId, 'obligation_terminal')
  if (process.defenderProjectId) {
    cancelEnforceProjectMut(draft, process.defenderProjectId, 'obligation_terminal')
  }

  removeFromSeizureIndex(draft, process)
  draft.seizureProcesses[seizureProcessId] = { ...process, status: 'failed' }
}
