import type { WorldState } from '../types/world'
import type { SimulationConfig } from '../config/defaultConfig'
import type { PolityId, HoldingId, AimId, ProjectId, ClaimId, SeizureProcessId } from '../types/ids'
import { createSeizureProcessId } from '../types/ids'
import type { SeizureProcess, SeizureProcessStatus } from '../types/seizureProcess'
import { calcPolityMilitaryPower } from '../selectors/militarySelectors'
import { getPolityLeader } from '../selectors/officeSelectors'
import { getRoleScore, abilityOutputFactor } from '../selectors/abilitySelectors'
import { getProvinceHoldings } from '../selectors/landContractSelectors'
import { planSeizureTransfer, getSeizureDisplacedPolityIds } from '../selectors/seizureSelectors'
import { applyLandContractTransferPlan, eliminateContractFromChain } from './landContractMutations'
import { createClaimFromLostTerritoryMut } from './claimMutations'
import { removeObligationPressuresMut } from './pressureMutations'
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

export type SeizureSuccessResult = {
  // 権利を失った領主へ発行した請求権 (呼び出し側が CLAIM_CREATED を発行する)
  claimIds: ClaimId[]
  // 権利を失った領主 (防御側が先頭)
  displacedPolityIds: PolityId[]
}

// 決着後の Holding に land_claim grace period を設定し、即座の再押領/再請求を防ぐ
// (land_claim 外交劇の終結 (cleanupTerminalDiplomacy.ts) と同じ config を使う)。
function protectHoldingMut(
  draft: WorldState,
  config: SimulationConfig,
  holdingId: HoldingId,
  absoluteWeek: number,
): void {
  const holding = draft.holdings[holdingId]
  if (!holding) return
  draft.holdings[holdingId] = {
    ...holding,
    landClaimProtectedUntilWeek: absoluteWeek + config.landClaimGracePeriodYears * WEEKS_PER_YEAR,
  }
}

function finishSeizureMut(
  draft: WorldState,
  process: SeizureProcess,
  status: 'succeeded' | 'failed',
): void {
  cancelEnforceProjectMut(draft, process.aggressorProjectId, 'obligation_terminal')
  if (process.defenderProjectId) {
    cancelEnforceProjectMut(draft, process.defenderProjectId, 'obligation_terminal')
  }
  removeObligationPressuresMut(draft, { kind: 'seizure_process', id: process.id })
  removeFromSeizureIndex(draft, process)
  draft.seizureProcesses[process.id] = { ...process, status }
}

// 押領成立: aggressor へ土地を移し、権利を失った領主に請求権を発行して両 Project を終了する。
// 土地を移せない場合は何も変更せず undefined を返す (v0.68: 以前は土地が動かないまま成立扱いだった)。
// イベント発行は呼び出し側 (tick/seizureResolution.ts) の責務。
export function resolveSeizureSuccessMut(
  draft: WorldState,
  config: SimulationConfig,
  seizureProcessId: SeizureProcessId,
  absoluteWeek: number,
): SeizureSuccessResult | undefined {
  const process = draft.seizureProcesses[seizureProcessId]
  if (!process || isTerminalSeizureStatus(process.status)) return undefined
  const holding = draft.holdings[process.holdingId]
  if (!holding) return undefined

  const input = {
    holdingId: process.holdingId,
    aggressorPolityId: process.aggressorPolityId,
    defenderPolityId: process.defenderPolityId,
  }
  const plan = planSeizureTransfer(draft, input)
  if (!plan) return undefined
  // 契約を書き換える前に、権利を失う領主を確定する。
  const displacedPolityIds = getSeizureDisplacedPolityIds(draft, plan, input)

  const transferParams = {
    holdingId: process.holdingId,
    toPolityId: process.aggressorPolityId,
    provinceId: holding.provinceId,
  }
  if (plan.kind === 'direct') {
    Object.assign(draft, applyLandContractTransferPlan(draft, plan.plan, transferParams))
  } else {
    let next: WorldState = draft
    // 末端から順に取り除く (残った契約の親子関係を都度つなぎ直さずに済む)。
    for (const contractId of [...plan.removedContractIds].reverse()) {
      next = eliminateContractFromChain(next, contractId)
    }
    next = applyLandContractTransferPlan(
      next,
      { kind: 'swap_grantee', contractId: plan.contractId },
      transferParams,
    )
    Object.assign(draft, next)
  }

  const claimIds = displacedPolityIds.map((polityId) =>
    createClaimFromLostTerritoryMut(
      draft,
      config,
      polityId,
      process.holdingId,
      { kind: 'seizure_loss', seizureProcessId },
      config.claimSeizureLossStrength,
      absoluteWeek,
    ),
  )
  protectHoldingMut(draft, config, process.holdingId, absoluteWeek)
  finishSeizureMut(draft, process, 'succeeded')
  return { claimIds, displacedPolityIds }
}

// 押領失敗: 両 Project を終了して SeizureProcess を failed 化する (領地移転・Claim発行なし)。
// 係争化していた場合だけ grace period を付け、最後通牒と断念の繰り返しを防ぐ。
export function resolveSeizureFailureMut(
  draft: WorldState,
  config: SimulationConfig,
  seizureProcessId: SeizureProcessId,
  absoluteWeek: number,
): void {
  const process = draft.seizureProcesses[seizureProcessId]
  if (!process || isTerminalSeizureStatus(process.status)) return
  if (process.status === 'contested') {
    protectHoldingMut(draft, config, process.holdingId, absoluteWeek)
  }
  finishSeizureMut(draft, process, 'failed')
}
