import { describe, it, expect } from 'vitest'
import { buildPolityColorMap, buildHouseColorMap } from './polityColors'

describe('政体・家の色 (v0.69)', () => {
  it('新しい政体や家が増えても既存の色は変わらない', () => {
    const before = buildPolityColorMap(['c-0', 'c-1', 'dp-2'])
    const after = buildPolityColorMap(['c-0', 'c-1', 'c-2', 'dp-2', 'dp-10'])
    for (const id of Object.keys(before)) expect(after[id]).toBe(before[id])
    const houses = buildHouseColorMap(['h-0', 'h-1'])
    expect(buildHouseColorMap(['dh-3', 'h-0', 'h-1'])['h-1']).toBe(houses['h-1'])
  })

  it('連番の政体は別の色になる', () => {
    const map = buildPolityColorMap(['c-0', 'c-1', 'c-2', 'c-3'])
    expect(new Set(Object.values(map)).size).toBe(4)
  })
})
