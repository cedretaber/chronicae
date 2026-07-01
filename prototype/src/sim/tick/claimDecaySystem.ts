import type { TickContext, CreateSimEventInput } from './context'
import type { ClaimId } from '../types/ids'
import type { SimEvent } from '../types/event'
import type { EventId } from '../types/ids'
import { buildClaimExpiredInput } from './seizureClaimEvents'

// v0.65 Claim 年次減衰: active な Claim の strength を毎年 claimStrengthDecayPerYear だけ減らす。
//   strength が 0 以下になったら expired、claimant polity が完全消滅 (abolish) したら voided にする。
//   inactive polity の Claim は維持する — 領土を失ったからこそ請求権に意味がある。
//   exercised/expired/voided の Claim は既に確定状態なので触らない。
export function runClaimDecaySystem(ctx: TickContext): TickContext {
  const { state, config } = ctx
  const claimIds = Object.keys(state.claims).sort() as ClaimId[]
  if (claimIds.length === 0) return ctx

  let changed = false
  const nextClaims = { ...state.claims }

  const newEvents: SimEvent[] = []
  let nextEventIndex = ctx.nextEventIndex
  function emitEvent(input: CreateSimEventInput): void {
    const id = `e-${state.absoluteWeek}-${nextEventIndex}` as EventId
    nextEventIndex++
    newEvents.push({
      id,
      year: state.currentYear,
      weekOfYear: state.currentWeekOfYear,
      type: input.type,
      importance: input.importance,
      messageKey: input.messageKey,
      messageParams: input.messageParams,
      entityRefs: input.entityRefs ?? [],
      reasons: input.reasons ?? [],
      effects: input.effects ?? [],
    })
  }

  for (const id of claimIds) {
    const claim = nextClaims[id]
    if (!claim || claim.status !== 'active') continue

    const polity = state.polities[claim.claimantPolityId]
    if (!polity) {
      nextClaims[id] = { ...claim, status: 'voided' }
      changed = true
      continue
    }

    const nextStrength = claim.strength - config.claimStrengthDecayPerYear
    if (nextStrength <= 0) {
      nextClaims[id] = { ...claim, strength: 0, status: 'expired' }
      emitEvent(buildClaimExpiredInput(state, claim))
    } else {
      nextClaims[id] = { ...claim, strength: nextStrength }
    }
    changed = true
  }

  if (!changed) return ctx
  return {
    ...ctx,
    state: { ...state, claims: nextClaims },
    events: [...ctx.events, ...newEvents],
    nextEventIndex,
  }
}
