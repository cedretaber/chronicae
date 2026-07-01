import type { TickContext } from './context'
import type { ClaimId } from '../types/ids'

// v0.65 Claim 年次減衰: active な Claim の strength を毎年 claimStrengthDecayPerYear だけ減らす。
//   strength が 0 以下になったら expired、claimant polity が消滅/非 active になったら voided にする。
//   exercised/expired/voided の Claim は既に確定状態なので触らない。
export function runClaimDecaySystem(ctx: TickContext): TickContext {
  const { state, config } = ctx
  const claimIds = Object.keys(state.claims).sort() as ClaimId[]
  if (claimIds.length === 0) return ctx

  let changed = false
  const nextClaims = { ...state.claims }

  for (const id of claimIds) {
    const claim = nextClaims[id]
    if (!claim || claim.status !== 'active') continue

    const polity = state.polities[claim.claimantPolityId]
    if (!polity || !polity.active) {
      nextClaims[id] = { ...claim, status: 'voided' }
      changed = true
      continue
    }

    const nextStrength = claim.strength - config.claimStrengthDecayPerYear
    if (nextStrength <= 0) {
      nextClaims[id] = { ...claim, strength: 0, status: 'expired' }
    } else {
      nextClaims[id] = { ...claim, strength: nextStrength }
    }
    changed = true
  }

  if (!changed) return ctx
  return { ...ctx, state: { ...state, claims: nextClaims } }
}
