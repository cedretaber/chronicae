import { describe, expect, it } from 'vitest'
import type { WorldState } from '../types/world'
import type { TickContext } from './context'
import type { HouseId, PersonId } from '../types/ids'
import { createRng } from '../rng/rng'
import { defaultConfig } from '../config/defaultConfig'
import { makeEmptyV016State, withHouse, withPerson } from '../testFixtures'
import { runAttitudeDecaySystem } from './attitudeDecaySystem'

const HOUSE = 'h-0' as HouseId
const PERSON = 'pe-0' as PersonId

function makeCtx(state: WorldState): TickContext {
  return {
    state,
    rng: createRng('attitude-decay-test'),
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

function buildState(attitudes: Record<string, { affection: number; respect: number }>): WorldState {
  let s = makeEmptyV016State()
  s = withHouse(s, HOUSE)
  s = withPerson(s, PERSON, { houseId: HOUSE, attitudes })
  return s
}

describe('runAttitudeDecaySystem pruning', () => {
  it('prunes entries whose decayed |affection|+|respect| falls below attitudePruneEpsilon', () => {
    const ctx = makeCtx(
      buildState({
        'house:h-strong': { affection: -40, respect: 0 },
        'house:h-faded': { affection: 0.3, respect: 0.1 }, // decay 後 < 0.5
      }),
    )
    const result = runAttitudeDecaySystem(ctx)
    const attitudes = result.state.persons[PERSON]?.attitudes ?? {}
    expect(attitudes['house:h-strong']?.affection).toBeCloseTo(-40 * 0.995)
    expect(attitudes['house:h-faded']).toBeUndefined()
  })

  it('keeps entries at or above the epsilon', () => {
    const ctx = makeCtx(buildState({ 'house:h-x': { affection: 1, respect: 1 } }))
    const result = runAttitudeDecaySystem(ctx)
    expect(result.state.persons[PERSON]?.attitudes['house:h-x']).toBeDefined()
  })
})
