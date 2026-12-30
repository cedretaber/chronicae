import type { WorldState } from '../types/world'
import type { SimulationConfig } from '../config/defaultConfig'
import type { Holding } from '../types/landContract'
import { isProtectedFromPolity } from './polityRelations'
import { planSeizureTransfer } from './seizureSelectors'
import type { ClaimId, HoldingId, PolityId } from '../types/ids'
import { calcPolityMilitaryPower } from './militarySelectors'
import { getPolityLeader } from './officeSelectors'
import { getRoleScore, abilityOutputFactor } from './abilitySelectors'
import { getProvinceHoldings } from './landContractSelectors'

// aggressor が対象 holding に対して持つ active な請求権。
export function findActiveClaimForHolding(
  state: WorldState,
  holdingId: HoldingId,
  claimantPolityId: PolityId,
): ClaimId | undefined {
  return (state.claimIndex.byHolding[holdingId as string] ?? []).find((claimId) => {
    const claim = state.claims[claimId]
    return claim?.status === 'active' && claim.claimantPolityId === claimantPolityId
  })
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
  return getProvinceHoldings(state, holding.provinceId).some(
    (h) => h.id !== holdingId && state.holdingTerminalPolityCache[h.id] === aggressorPolityId,
  )
}

// 押領の週あたり進捗。軍事力比・指導者の統治能力・請求権の有無・隣接 Holding の有無から決まる (§2.7)。
// v0.69: createSeizureProcessMut から切り出し、起案前の見込み判定 (canSeizureSucceed) と共有する。
export function computeSeizureProgressRates(
  state: WorldState,
  config: SimulationConfig,
  input: {
    holdingId: HoldingId
    aggressorPolityId: PolityId
    defenderPolityId: PolityId
    hasClaim: boolean
  },
): { aggressorProgressRate: number; defenderProgressRate: number } {
  const { holdingId, aggressorPolityId, defenderPolityId, hasClaim } = input
  const aggressorPower = calcPolityMilitaryPower(state, config, aggressorPolityId)
  const defenderPower = calcPolityMilitaryPower(state, config, defenderPolityId)
  const totalPower = aggressorPower + defenderPower
  // -1 (defender 圧倒) .. +1 (aggressor 圧倒) の軍事力優位度。
  const powerEdge = totalPower > 0 ? (aggressorPower - defenderPower) / totalPower : 0

  const aggressorLeaderId = getPolityLeader(state, aggressorPolityId)
  const aggressorAbilityFactor = aggressorLeaderId
    ? abilityOutputFactor(getRoleScore(state, aggressorLeaderId, 'governance'), config)
    : 1
  const defenderLeaderId = getPolityLeader(state, defenderPolityId)
  const defenderAbilityFactor = defenderLeaderId
    ? abilityOutputFactor(getRoleScore(state, defenderLeaderId, 'governance'), config)
    : 1

  let aggressorProgressRate =
    config.seizureBaseProgressPerTask *
    (1 + powerEdge * config.seizureMilitaryPowerWeight) *
    (1 + (aggressorAbilityFactor - 1) * config.seizureAbilityWeight)
  const defenderProgressRate =
    config.seizureBaseProgressPerTask *
    (1 - powerEdge * config.seizureMilitaryPowerWeight) *
    (1 + (defenderAbilityFactor - 1) * config.seizureAbilityWeight)

  // Claim 保有 (過去にこの Holding を失った請求権) は aggressor の押領を正当化し勢いを増す。
  if (hasClaim) aggressorProgressRate *= config.seizureClaimBonus
  // 同一 Province 内に既存拠点があれば補給線ボーナス。
  if (hasAggressorAdjacentHolding(state, holdingId, aggressorPolityId)) {
    aggressorProgressRate *= config.seizureAdjacentHoldingBonus
  }

  // 軍事的に絶望的な側でも最低限の進行は保証する (rate 0 化による永久膠着を避ける)。
  return {
    aggressorProgressRate: Math.max(0.5, aggressorProgressRate),
    defenderProgressRate: Math.max(0.5, defenderProgressRate),
  }
}

// v0.69: 期限までに進捗差が成立ライン (100) へ届く見込みがあるか。
//   週次の差に、押領 Project を終えるまでの作業成功ぶんの加算を足して見積もる。
export function canSeizureSucceed(
  state: WorldState,
  config: SimulationConfig,
  input: { holdingId: HoldingId; aggressorPolityId: PolityId; defenderPolityId: PolityId },
): boolean {
  const { aggressorProgressRate, defenderProgressRate } = computeSeizureProgressRates(
    state,
    config,
    {
      ...input,
      hasClaim:
        findActiveClaimForHolding(state, input.holdingId, input.aggressorPolityId) !== undefined,
    },
  )
  const expectedTaskSuccesses = Math.ceil(
    config.projectDefaultTargetProgress / config.projectAdvanceProgressSuccess,
  )
  const expectedLead =
    (aggressorProgressRate - defenderProgressRate) * config.seizureDeadlineWeeks +
    expectedTaskSuccesses * config.seizureTaskCompletionBonus
  return expectedLead >= 100
}

// 押領で実際に奪える見込みのある土地なら、その持ち主を返す。
//   目標の候補選びと、覇業の時代の判定 (v0.72) が共有する。
export function getSeizableHoldingOwner(
  state: WorldState,
  config: SimulationConfig,
  aggressorPolityId: PolityId,
  holding: Holding,
): PolityId | undefined {
  const defenderPolityId = state.holdingTerminalPolityCache[holding.id]
  if (!defenderPolityId || defenderPolityId === aggressorPolityId) return undefined
  if (isProtectedFromPolity(state, defenderPolityId, aggressorPolityId)) return undefined
  // land_claim grace 中の holding は奪取対象にしない
  if (state.absoluteWeek < (holding.landClaimProtectedUntilWeek ?? 0)) return undefined
  const input = { holdingId: holding.id, aggressorPolityId, defenderPolityId }
  // v0.68: 奪っても土地を移せない holding は狙わない (同じ家が治める国もここで除かれる)
  if (!planSeizureTransfer(state, input)) return undefined
  // v0.69: 期限内に奪いきれる見込みがない holding は狙わない
  return canSeizureSucceed(state, config, input) ? defenderPolityId : undefined
}
