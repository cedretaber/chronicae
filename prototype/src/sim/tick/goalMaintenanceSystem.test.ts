import { describe, it, expect } from 'vitest'
import { makeEmptyV016State, withGoal, withHouse, withProvince } from '../testFixtures'
import { createRng } from '../rng/rng'
import { defaultConfig } from '../config/defaultConfig'
import { createTickContext } from './context'
import { runGoalMaintenanceSystem } from './goalMaintenanceSystem'
import { getActiveGoalForOwner } from '../selectors/goalSelectors'
import type { Goal } from '../types/goal'
import type { GoalId, HouseId, ProvinceId } from '../types/ids'

const H = 'h-1' as HouseId
const G = 'goal-old' as GoalId
const owner = { kind: 'house', id: H } as const

function review(years: number, overrides: Partial<Goal> = {}, wealth = 100): Goal {
  const p = 'pr-1' as ProvinceId
  let s = withProvince(makeEmptyV016State(), p)
  s = withHouse(s, H, { seatProvinceId: p, wealth })
  s = { ...s, absoluteWeek: years * 48 }
  s = withGoal(s, G, owner, 'preserve_power_base', {
    createdWeek: 0,
    minimumUntilWeek: 144,
    nextReviewWeek: 0,
    ...overrides,
  })
  const ctx = createTickContext({ state: s, rng: createRng('goal'), config: defaultConfig })
  return getActiveGoalForOwner(runGoalMaintenanceSystem(ctx).state, owner)!
}

describe('方針の見直し (v0.70)', () => {
  it('しばらくは成果が無くても続ける', () => {
    expect(review(8).id).toBe(G)
  })

  it('成果の無い年が続くと、別の方針に替える', () => {
    const next = review(30)
    expect(next.id).not.toBe(G)
    expect(next.kind).not.toBe('preserve_power_base')
  })

  it('最近成果が出ていれば、古い方針でも続ける', () => {
    expect(review(30, { lastProgressWeek: 28 * 48 }).id).toBe(G)
  })
})
