import type { TickContext } from '../tick/context'
import type { WorldState } from '../types/world'
import type { DiplomaticPlay, DiplomaticOffer, DiplomaticDemand } from '../types/diplomaticPlay'
import type { DiplomaticOfferId, DiplomaticPlayId, PolityId } from '../types/ids'
import type { OrganizationRef } from '../types/office'
import { createDiplomaticOfferId } from '../types/ids'
import { resolveLandContractDefaultState } from './landContractDefaultMutations'
import { WEEKS_PER_YEAR } from '../utils/timeUtils'
import {
  applyLandContractTransferGoal,
  adjustLandContractTaxRate,
  eliminateContractFromChain,
} from './landContractMutations'

// ─── Offer lifecycle mutations (mutable — operate on WorldState directly) ───

export function createDiplomaticOfferMut(
  ws: WorldState,
  playId: DiplomaticPlayId,
  proposedBy: OrganizationRef,
  demands: DiplomaticDemand[],
  reasonIds: import('../types/ids').DecisionReasonId[],
): DiplomaticOfferId {
  const play = ws.diplomaticPlays[playId]
  if (play && play.currentOfferId) {
    withdrawCurrentOfferMut(ws, play)
  }

  const offerId = createDiplomaticOfferId(ws.nextDiplomaticOfferId)
  ws.nextDiplomaticOfferId++

  const offer: DiplomaticOffer = {
    id: offerId,
    playId,
    proposedBy,
    demands,
    status: 'pending',
    createdWeek: ws.absoluteWeek,
    reasonIds,
  }
  ws.diplomaticOffers[offerId] = offer

  if (play) {
    ws.diplomaticPlays[playId] = {
      ...play,
      currentOfferId: offerId,
      offerHistoryIds: [...play.offerHistoryIds, offerId],
    }
  }

  return offerId
}

function withdrawCurrentOfferMut(ws: WorldState, play: DiplomaticPlay): void {
  if (!play.currentOfferId) return
  const offer = ws.diplomaticOffers[play.currentOfferId]
  if (offer && offer.status === 'pending') {
    ws.diplomaticOffers[play.currentOfferId] = { ...offer, status: 'withdrawn' }
  }
}

// ─── Demand application ───

function applyDemand(
  ctx: TickContext,
  play: DiplomaticPlay,
  demand: DiplomaticDemand,
  allDemands: DiplomaticDemand[],
): TickContext {
  switch (demand.kind) {
    case 'pay_wealth':
      return applyPayWealth(ctx, demand)

    case 'transfer_land_contract':
      return applyTransferLandContract(ctx, play, demand, allDemands)

    case 'change_contract_tax_rate':
      return applyChangeContractTaxRate(ctx, play, demand)

    case 'status_quo':
      return ctx

    case 'popular_tax_relief':
      return ctx

    // v0.48: 代官罷免・独立は revolt_negotiation の env-factor 経路 (diplomaticPlayRevolt) で
    //   決着するため、offer 適用経路では no-op。
    case 'bailiff_dismissal':
      return ctx

    case 'secession':
      return ctx

    // v0.67: 奪取の適用は progressSubjugation 側の責務 (hostility 記録順序の都合)。ここでは no-op。
    case 'submit_polity':
      return ctx

    // v0.68: 土地の移転は progressSeizureUltimatum が押領の成立として行う。ここでは no-op。
    case 'yield_seizure':
      return ctx
  }
}

function applyPayWealth(
  ctx: TickContext,
  demand: Extract<DiplomaticDemand, { kind: 'pay_wealth' }>,
): TickContext {
  const state = ctx.state
  const amount = demand.amount
  if (amount <= 0) return ctx

  // Deduct from source
  let nextState = state
  if (demand.from.kind === 'polity') {
    const polity = nextState.polities[demand.from.id]
    if (!polity?.active) return ctx
    nextState = {
      ...nextState,
      polities: {
        ...nextState.polities,
        [demand.from.id]: {
          ...polity,
          treasury: Math.max(0, polity.treasury - amount),
        },
      },
    }
  } else if (demand.from.kind === 'house') {
    const house = nextState.houses[demand.from.id]
    if (!house) return ctx
    nextState = {
      ...nextState,
      houses: {
        ...nextState.houses,
        [demand.from.id]: {
          ...house,
          wealth: Math.max(0, house.wealth - amount),
        },
      },
    }
  } else {
    // v0.61: 商会は外交 actor にならない (integrity が弾く)。到達したら no-op。
    return ctx
  }

  // Add to recipient
  if (demand.to.kind === 'polity') {
    const polity = nextState.polities[demand.to.id]
    if (!polity?.active) return { ...ctx, state: nextState }
    nextState = {
      ...nextState,
      polities: {
        ...nextState.polities,
        [demand.to.id]: {
          ...polity,
          treasury: polity.treasury + amount,
        },
      },
    }
  } else if (demand.to.kind === 'house') {
    const house = nextState.houses[demand.to.id]
    if (!house) return { ...ctx, state: nextState }
    nextState = {
      ...nextState,
      houses: {
        ...nextState.houses,
        [demand.to.id]: {
          ...house,
          wealth: house.wealth + amount,
        },
      },
    }
  } else {
    // v0.61: 商会は外交 actor にならない。到達したら no-op。
    return { ...ctx, state: nextState }
  }

  return { ...ctx, state: nextState }
}

function applyTransferLandContract(
  ctx: TickContext,
  play: DiplomaticPlay,
  demand: Extract<DiplomaticDemand, { kind: 'transfer_land_contract' }>,
  allDemands: DiplomaticDemand[],
): TickContext {
  // Derive fromPolityId: the target (defender) of the play is the current holder
  const fromPolityId = play.target.id as PolityId
  const reason = allDemands.some((d) => d.kind === 'pay_wealth') ? 'purchase' : 'cession'

  const result = applyLandContractTransferGoal(ctx, {
    holdingId: demand.holdingId,
    fromPolityId,
    toPolityId: demand.toPolityId,
    reason,
  })

  if (!result.ok) return ctx
  return result.value.ctx
}

function applyChangeContractTaxRate(
  ctx: TickContext,
  play: DiplomaticPlay,
  demand: Extract<DiplomaticDemand, { kind: 'change_contract_tax_rate' }>,
): TickContext {
  const newRate = demand.newTaxRateToGrantor
  const config = ctx.config

  // v0.53 Phase 4: enforce_land_contract_default 由来 (resolvesLandContractDefaultId あり) は
  //   契約の「復元」が目的なので、境界税率でも契約を eliminate しない (税率調整 + default 解消のみ)。
  const isEnforceRestore = demand.resolvesLandContractDefaultId !== undefined
  if (
    !isEnforceRestore &&
    (newRate <= config.taxRevisionMinRate || newRate >= config.taxRevisionMaxRate)
  ) {
    const contract = ctx.state.landContracts[demand.landContractId]
    if (contract) {
      const isReduction = newRate <= config.taxRevisionMinRate
      if (isReduction && play.issue?.kind === 'contract_tax_revision') {
        const chain = ctx.state.landContractIndex.byHolding[play.issue.holdingId] ?? []
        const defenderPolityId = play.target.kind === 'polity' ? play.target.id : undefined
        const defenderContract = defenderPolityId
          ? chain
              .map((cid) => ctx.state.landContracts[cid])
              .filter((c): c is NonNullable<typeof c> => !!c)
              .find((c) => c.granteePolityId === defenderPolityId && !c.rootAuthorityId)
          : undefined
        if (defenderContract) {
          const newState = eliminateContractFromChain(
            ctx.state,
            defenderContract.id,
            defenderContract.terms.taxRateToGrantor,
          )
          return { ...ctx, state: newState }
        }
      } else {
        if (!contract.rootAuthorityId) {
          const newState = eliminateContractFromChain(ctx.state, demand.landContractId)
          return { ...ctx, state: newState }
        }
      }
    }
  }

  let newState = adjustLandContractTaxRate(ctx.state, demand.landContractId, newRate)
  const updatedContract = newState.landContracts[demand.landContractId]
  if (updatedContract) {
    newState = {
      ...newState,
      landContracts: {
        ...newState.landContracts,
        [demand.landContractId]: {
          ...updatedContract,
          terms: {
            ...updatedContract.terms,
            termsProtectedUntilWeek:
              ctx.state.absoluteWeek + config.taxRevisionGracePeriodYears * WEEKS_PER_YEAR,
          },
        },
      },
    }
  }
  // v0.53 Phase 4: enforce 由来の和平/受諾なら対象 default を resolved にする (peaceful restore)。
  newState = resolveLandContractDefaultState(newState, demand.resolvesLandContractDefaultId)
  return { ...ctx, state: newState }
}

// ─── Settled offer application ───

export function applySettledOffer(
  ctx: TickContext,
  play: DiplomaticPlay,
  offer: DiplomaticOffer,
): TickContext {
  let currentCtx = ctx
  for (const demand of offer.demands) {
    currentCtx = applyDemand(currentCtx, play, demand, offer.demands)
  }
  return currentCtx
}
