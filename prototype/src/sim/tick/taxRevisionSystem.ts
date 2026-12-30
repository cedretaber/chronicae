import type { TickContext } from './context'
import type { PolityId, HoldingId, DiplomaticPlayId } from '../types/ids'
import { randomFloat } from '../rng/rng'
import { adjustLandContractTaxRate } from '../mutations/landContractMutations'
import { getPolityLeader } from '../selectors/officeSelectors'

// 上位の国 (grantor) が、自国の国庫不足などを理由に、直属の下位契約の上納率を引き上げる。
// v0.70: 以前は受け手の国庫不足で受け手自身の上納率を上げており、困窮した国ほど手取りが減っていた。
export function runTaxRevisionSystem(ctx: TickContext): TickContext {
  const config = ctx.config
  if (!config.taxRevisionSystemEnabled) return ctx

  const state = ctx.state
  let nextState = state

  const activeRevoltHoldings = new Set<HoldingId>()
  for (const playId of Object.keys(state.diplomaticPlays) as DiplomaticPlayId[]) {
    const play = state.diplomaticPlays[playId]
    if (!play || play.status !== 'active' || play.kind !== 'revolt_negotiation') continue
    if (
      play.primaryDemand?.kind === 'popular_tax_relief' ||
      play.primaryDemand?.kind === 'bailiff_dismissal' ||
      play.primaryDemand?.kind === 'secession'
    ) {
      activeRevoltHoldings.add(play.primaryDemand.holdingId)
    }
  }

  for (const polityIdStr of Object.keys(state.polities).sort()) {
    const polityId = polityIdStr as PolityId
    const polity = state.polities[polityId]
    if (!polity || !polity.active) continue
    if (polity.kind === 'commonwealth') continue

    const leaderId = getPolityLeader(nextState, polityId)
    const leader = leaderId ? nextState.persons[leaderId] : undefined

    const granteeContracts = nextState.landContractIndex.byGranteePolity[polityId] ?? []

    for (const ownContractId of granteeContracts) {
      // この国が土地を授けた相手との契約 (1 契約につき子は最大 1 つ)。上げるのはこの契約の上納率。
      const contractId = nextState.landContractIndex.byParent[ownContractId]
      if (!contractId) continue
      const contract = nextState.landContracts[contractId]
      if (!contract) continue
      const grantee = nextState.polities[contract.granteePolityId]
      if (!grantee || !grantee.active || grantee.kind === 'commonwealth') continue
      // v0.53: active LandContractDefault (revolt_independence 含む) がある契約は税改定対象外
      if (nextState.landContractDefaultIndex.byContract[contractId as string]) continue

      const holdingId = contract.holdingId
      if (!holdingId) continue
      if (activeRevoltHoldings.has(holdingId)) continue

      if (
        contract.taxIncreaseCooldownUntilWeek !== undefined &&
        contract.taxIncreaseCooldownUntilWeek > nextState.absoluteWeek
      ) {
        continue
      }
      // v0.69: 減税の譲歩などで条件が保護されている間は、すぐ増税し直さない。
      if (
        contract.termsProtectedUntilWeek !== undefined &&
        contract.termsProtectedUntilWeek > nextState.absoluteWeek
      ) {
        continue
      }

      const holding = nextState.holdings[holdingId]
      if (!holding) continue

      const currentTaxRate = contract.terms.taxRateToGrantor

      let increaseScore = 0
      let avoidScore = 0

      const treasuryNeed = Math.max(0, config.taxRevisionTreasuryThreshold - polity.treasury)
      increaseScore += treasuryNeed * config.taxRevisionTreasuryNeedFactor

      const holdingPopIds = nextState.popIndex.byHolding[holdingId] ?? []
      let holdingUnrest = 0
      let popCount = 0
      for (const popId of holdingPopIds) {
        const pop = nextState.popGroups[popId]
        if (!pop) continue
        holdingUnrest += pop.unrest
        popCount++
      }
      if (popCount > 0) holdingUnrest /= popCount

      if (holdingUnrest < config.taxRevisionUnrestSafeThreshold) {
        increaseScore +=
          (config.taxRevisionUnrestSafeThreshold - holdingUnrest) *
          config.taxRevisionLowUnrestFactor
      }

      if (leader) {
        increaseScore += leader.traits.ambition * config.taxRevisionAmbitionFactor
        avoidScore += leader.traits.caution * Math.abs(config.taxRevisionCautionPenalty)
        avoidScore += leader.abilities.insight * Math.abs(config.taxRevisionInsightPenalty) * 0.01
      }

      if (polity.lastWarWeek !== undefined) {
        const weeksSinceWar = nextState.absoluteWeek - polity.lastWarWeek
        if (weeksSinceWar < 96) {
          increaseScore += config.taxRevisionWarBonus
        }
      }

      if (holdingUnrest > config.taxRevisionUnrestDangerThreshold) {
        avoidScore +=
          (holdingUnrest - config.taxRevisionUnrestDangerThreshold) *
          config.taxRevisionHighUnrestPenalty
      }

      if (holding.lastRevoltSuppressedWeek !== undefined) {
        const weeksSince = nextState.absoluteWeek - holding.lastRevoltSuppressedWeek
        if (weeksSince < config.taxRevisionRecentRevoltDecayWeeks) {
          const decay = 1 - weeksSince / config.taxRevisionRecentRevoltDecayWeeks
          avoidScore += config.taxRevisionRecentRevoltPenalty * decay
        }
      }
      if (holding.lastRevoltSettledWeek !== undefined) {
        const weeksSince = nextState.absoluteWeek - holding.lastRevoltSettledWeek
        if (weeksSince < config.taxRevisionRecentRevoltDecayWeeks) {
          const decay = 1 - weeksSince / config.taxRevisionRecentRevoltDecayWeeks
          avoidScore += config.taxRevisionRecentRevoltPenalty * decay * 0.5
        }
      }

      if (currentTaxRate > config.taxRevisionHighTaxThreshold) {
        avoidScore +=
          (currentTaxRate - config.taxRevisionHighTaxThreshold) *
          config.taxRevisionHighTaxPenalty *
          100
      }

      const { value: noise, rng: rng1 } = randomFloat(ctx.rng)
      ctx = { ...ctx, rng: rng1 }
      const decision = increaseScore - avoidScore + (noise - 0.5) * 10

      if (decision <= config.taxRevisionDecisionThreshold) continue

      const { value: deltaRoll, rng: rng2 } = randomFloat(ctx.rng)
      ctx = { ...ctx, rng: rng2 }
      const delta =
        config.taxRevisionMinDelta +
        deltaRoll * (config.taxRevisionMaxDelta - config.taxRevisionMinDelta)
      const newRate = Math.min(config.taxRevisionSystemMaxRate, currentTaxRate + delta)

      if (newRate <= currentTaxRate) continue

      nextState = adjustLandContractTaxRate(nextState, contractId, newRate)

      const updatedContract = nextState.landContracts[contractId]
      if (updatedContract) {
        nextState = {
          ...nextState,
          landContracts: {
            ...nextState.landContracts,
            [contractId]: {
              ...updatedContract,
              lastTaxChangedWeek: nextState.absoluteWeek,
              previousTaxRate: currentTaxRate,
              taxIncreaseCooldownUntilWeek:
                nextState.absoluteWeek + config.taxRevisionCooldownWeeks,
            },
          },
        }
      }
    }
  }

  return { ...ctx, state: nextState }
}
