import type { WorldState } from '@sim/types/world'

export type WatchlistType = 'polity' | 'house' | 'person' | 'project'

// v0.69: ID の prefix ではなく実体の所在で種別を決める。実行中に生まれた家・国は別 prefix を持つ。
export function inferWatchlistType(state: WorldState, id: string): WatchlistType | null {
  if (id in state.polities) return 'polity'
  if (id in state.houses) return 'house'
  if (id in state.persons) return 'person'
  if (id in state.projects) return 'project'
  return null
}
