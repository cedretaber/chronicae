import { describe, expect, it } from 'vitest'
import type { WorldState } from '../types/world'
import type { TickContext } from './context'
import type { Claim } from '../types/claim'
import type { ClaimId, HoldingId, LandContractId, PolityId } from '../types/ids'
import { createRng } from '../rng/rng'
import { defaultConfig } from '../config/defaultConfig'
import { makeEmptyV016State, withPolity } from '../testFixtures'
import { runClaimDecaySystem } from './claimDecaySystem'

const HOLDING_ID = 'hd-0' as HoldingId
const POLITY_ID = 'dp-0' as PolityId

function makeClaim(overrides: Partial<Claim> = {}): Claim {
  return {
    id: 'clm-0' as ClaimId,
    holdingId: HOLDING_ID,
    claimantPolityId: POLITY_ID,
    origin: { kind: 'contract_dissolved', landContractId: 'lc-0' as LandContractId },
    strength: 100,
    createdWeek: 0,
    status: 'active',
    ...overrides,
  }
}

function makeState(claims: Claim[], polityActive = true): WorldState {
  let state = makeEmptyV016State()
  state = withPolity(state, POLITY_ID, { active: polityActive })
  const claimsRecord: Record<ClaimId, Claim> = {}
  for (const c of claims) claimsRecord[c.id] = c
  return {
    ...state,
    claims: claimsRecord,
    claimIndex: {
      byClaimant: { [POLITY_ID as string]: claims.map((c) => c.id) },
      byHolding: { [HOLDING_ID as string]: claims.map((c) => c.id) },
    },
    nextClaimId: claims.length,
  }
}

function makeCtx(state: WorldState): TickContext {
  return {
    state,
    rng: createRng('claim-decay-test'),
    config: defaultConfig,
    events: [],
    nextEventIndex: 0,
    deathsThisTick: [],
    deathRolesThisTick: {},
    nextPersonIndex: 0,
    nextHouseIndex: 0,
    nextPolityIndex: 0,
  }
}

describe('runClaimDecaySystem', () => {
  it('decays strength of an active claim by claimStrengthDecayPerYear', () => {
    const claim = makeClaim({ strength: 100 })
    const ctx = makeCtx(makeState([claim]))

    const result = runClaimDecaySystem(ctx)

    const decayed = result.state.claims[claim.id]
    expect(decayed?.status).toBe('active')
    expect(decayed?.strength).toBe(100 - defaultConfig.claimStrengthDecayPerYear)
  })

  it('marks a claim as expired once strength reaches 0', () => {
    const claim = makeClaim({ strength: defaultConfig.claimStrengthDecayPerYear })
    const ctx = makeCtx(makeState([claim]))

    const result = runClaimDecaySystem(ctx)

    const decayed = result.state.claims[claim.id]
    expect(decayed?.status).toBe('expired')
    expect(decayed?.strength).toBe(0)
  })

  it('marks a claim as expired when decay would push strength below 0', () => {
    const claim = makeClaim({ strength: 1 })
    const ctx = makeCtx(makeState([claim]))

    const result = runClaimDecaySystem(ctx)

    const decayed = result.state.claims[claim.id]
    expect(decayed?.status).toBe('expired')
    expect(decayed?.strength).toBe(0)
  })

  it('keeps claims active when the claimant polity is inactive (territory lost = claim still valid)', () => {
    const claim = makeClaim({ strength: 100 })
    const ctx = makeCtx(makeState([claim], false))

    const result = runClaimDecaySystem(ctx)

    const decayed = result.state.claims[claim.id]
    expect(decayed?.status).toBe('active')
    expect(decayed?.strength).toBe(100 - ctx.config.claimStrengthDecayPerYear)
  })

  it('marks a claim as voided when the claimant polity no longer exists', () => {
    const claim = makeClaim({ strength: 100 })
    let state = makeState([claim])
    state = { ...state, polities: {} }
    const ctx = makeCtx(state)

    const result = runClaimDecaySystem(ctx)

    const decayed = result.state.claims[claim.id]
    expect(decayed?.status).toBe('voided')
  })

  it('does not touch exercised, expired, or voided claims', () => {
    const exercised = makeClaim({ id: 'clm-0' as ClaimId, status: 'exercised', strength: 50 })
    const expired = makeClaim({ id: 'clm-1' as ClaimId, status: 'expired', strength: 0 })
    const voided = makeClaim({ id: 'clm-2' as ClaimId, status: 'voided', strength: 30 })
    const ctx = makeCtx(makeState([exercised, expired, voided]))

    const result = runClaimDecaySystem(ctx)

    expect(result.state.claims[exercised.id]).toEqual(exercised)
    expect(result.state.claims[expired.id]).toEqual(expired)
    expect(result.state.claims[voided.id]).toEqual(voided)
  })

  it('is a no-op (returns same ctx) when there are no claims', () => {
    const ctx = makeCtx(makeState([]))

    const result = runClaimDecaySystem(ctx)

    expect(result).toBe(ctx)
  })
})
