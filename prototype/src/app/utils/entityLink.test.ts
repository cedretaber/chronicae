import { describe, it, expect } from 'vitest'
import type { WorldState } from '@sim/types/world'
import { resolveEntityLink } from './entityLink'

describe('resolveEntityLink (v0.69)', () => {
  it('商会の参照は商会ウィンドウへのリンクになる', () => {
    const state = {
      merchantCompanies: { 'mc-1': { nameKey: 'aldric' } },
    } as unknown as WorldState
    const link = resolveEntityLink(state, (cat, key) => `${cat}:${key}`, {
      kind: 'merchant_company',
      id: 'mc-1',
    })
    expect(link).toEqual({ id: 'mc-1', type: 'merchant_company', name: 'house:aldric' })
  })
})
