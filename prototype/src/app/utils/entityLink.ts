import type { EventEntityRef } from '@sim/types/event'
import type { ClanId, MerchantCompanyId } from '@sim/types/ids'
import type { WorldState } from '@sim/types/world'
import {
  getPolityShortName,
  getHouseDisplayName,
  getHoldingShortName,
  type ResolveName,
} from '@/app/hooks/entityNameHelpers'
import type { EntityType } from '@/app/stores/simulationStore'

export type EntityLink = { id: string; type: EntityType; name: string }

// entityRef を「detail window を開ける表示名つきリンク」に解決する (存在しない/window 無し → null)。
//   インライン本文・末尾チップ双方がこの 1 箇所を使う (リンク可能種別の列挙を 1 本に集約)。
//   war/faction/goal/aim/project 等は終結で消える・window が無い等の理由で null を返しリンク化しない。
export function resolveEntityLink(
  state: WorldState,
  resolveName: ResolveName,
  ref: Pick<EventEntityRef, 'kind' | 'id'>,
): EntityLink | null {
  switch (ref.kind) {
    case 'person': {
      const p = state.persons[ref.id as keyof typeof state.persons]
      return p
        ? { id: ref.id, type: 'person', name: resolveName('person', p.nameKey, p.nameKey) }
        : null
    }
    case 'house': {
      const h = state.houses[ref.id as keyof typeof state.houses]
      return h
        ? { id: ref.id, type: 'house', name: getHouseDisplayName(resolveName, h, h.nameKey) }
        : null
    }
    case 'polity': {
      const pl = state.polities[ref.id as keyof typeof state.polities]
      return pl
        ? { id: ref.id, type: 'polity', name: getPolityShortName(state, resolveName, pl.id) }
        : null
    }
    case 'province': {
      const pr = state.provinces[ref.id as keyof typeof state.provinces]
      return pr
        ? { id: ref.id, type: 'province', name: resolveName('province', pr.nameKey, ref.id) }
        : null
    }
    case 'holding': {
      const ho = state.holdings[ref.id as keyof typeof state.holdings]
      return ho
        ? { id: ref.id, type: 'holding', name: getHoldingShortName(state, resolveName, ho.id) }
        : null
    }
    case 'clan': {
      const c = state.clans[ref.id as ClanId]
      if (!c) return null
      const nh = state.houses[c.nameSourceHouseId]
      return { id: ref.id, type: 'clan', name: getHouseDisplayName(resolveName, nh, ref.id) }
    }
    case 'battleLog': {
      const b = state.battleLogs[ref.id as keyof typeof state.battleLogs]
      if (!b) return null
      const prov = state.provinces[b.provinceId]
      const place = prov
        ? resolveName('province', prov.nameKey, b.provinceId)
        : (b.provinceId as string)
      return { id: ref.id, type: 'battleLog', name: `⚔ ${place}` }
    }
    case 'merchant_company': {
      const m = state.merchantCompanies[ref.id as MerchantCompanyId]
      return m
        ? { id: ref.id, type: 'merchant_company', name: resolveName('house', m.nameKey, ref.id) }
        : null
    }
    default:
      return null
  }
}
