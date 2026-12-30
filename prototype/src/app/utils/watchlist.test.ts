import { describe, it, expect } from 'vitest'
import { generateWorld } from '@sim/worldgen/generateWorld'
import type { WorldState } from '@sim/types/world'
import { inferWatchlistType } from './watchlist'

describe('inferWatchlistType (v0.69)', () => {
  it('prefix ではなく実体の所在で種別を決める (dh- / dp- / pr-)', () => {
    const { world } = generateWorld('1')
    const state = {
      ...world,
      polities: { ...world.polities, 'dp-9': {} },
      houses: { ...world.houses, 'dh-9': {} },
      projects: { ...world.projects, 'pr-9': {} },
    } as unknown as WorldState
    expect(inferWatchlistType(state, 'dp-9')).toBe('polity')
    expect(inferWatchlistType(state, 'dh-9')).toBe('house')
    expect(inferWatchlistType(state, 'pr-9')).toBe('project')
    expect(inferWatchlistType(state, Object.keys(world.persons)[0]!)).toBe('person')
    expect(inferWatchlistType(state, 'pr-404')).toBeNull()
  })
})
