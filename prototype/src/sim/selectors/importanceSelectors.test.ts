import { describe, it, expect } from 'vitest'
import { generateWorld } from '../worldgen/generateWorld'
import type { SimEvent } from '../types/event'
import type { PersonId } from '../types/ids'
import type { WorldState } from '../types/world'
import { buildRecentInvolvementCounts, calcPersonImportanceScore } from './importanceSelectors'

function eventAt(absoluteWeek: number, ...personIds: string[]): SimEvent {
  return {
    year: Math.floor(absoluteWeek / 48),
    weekOfYear: (absoluteWeek % 48) + 1,
    entityRefs: personIds.map((id) => ({ kind: 'person', id })),
  } as unknown as SimEvent
}

describe('人物の重要度 (v0.69)', () => {
  const { world } = generateWorld('1')
  const state: WorldState = { ...world, absoluteWeek: 48 * 40 }
  const person = Object.values(state.persons).find((p) => p.alive && p.houseId)!
  const pid: PersonId = person.id

  it('直近の関与は 48 週 = 1 年ぶんだけ数える', () => {
    const counts = buildRecentInvolvementCounts(state, [
      eventAt(48 * 40 - 49, pid),
      eventAt(48 * 40 - 48, pid),
      eventAt(48 * 40 - 1, pid),
    ])
    expect(counts.get(pid)).toBe(2)
  })

  it('同じイベント内の重複参照は 1 回、スコアには 1 件あたり 5 点', () => {
    const base = calcPersonImportanceScore(state, pid, new Map())
    const counts = buildRecentInvolvementCounts(state, [eventAt(48 * 40 - 1, pid, pid)])
    expect(calcPersonImportanceScore(state, pid, counts)).toBeCloseTo(base + 5)
  })
})
