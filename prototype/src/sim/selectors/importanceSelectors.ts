import type { PersonId } from '../types/ids'
import type { WorldState } from '../types/world'
import type { SimEvent } from '../types/event'
import { getRoleScore } from './abilitySelectors'
import { WEEKS_PER_YEAR } from '../utils/timeUtils'

const OFFICE_BONUS: Record<string, number> = {
  leader: 40,
  administrator: 30,
  military: 20,
  treasurer: 20,
  advisor: 10,
}

// v0.69: 直近 1 年 (48 週) の関与件数を entity id ごとに数える。一覧では全生存者を評価するため、
//   人物ごとに eventHistory を走査せず 1 回の走査でまとめて作る。
export function buildRecentInvolvementCounts(
  state: WorldState,
  eventHistory: readonly SimEvent[],
): Map<string, number> {
  const cutoffWeek = state.absoluteWeek - WEEKS_PER_YEAR
  const counts = new Map<string, number>()
  for (const e of eventHistory) {
    if (e.year * WEEKS_PER_YEAR + e.weekOfYear - 1 < cutoffWeek) continue
    for (const id of new Set(e.entityRefs.map((r) => r.id))) {
      counts.set(id, (counts.get(id) ?? 0) + 1)
    }
  }
  return counts
}

export function calcPersonImportanceScore(
  state: WorldState,
  personId: PersonId,
  recentInvolvementCounts: ReadonlyMap<string, number>,
): number {
  const person = state.persons[personId]
  if (!person || !person.alive) return 0
  if (!person.houseId) return 0

  const house = state.houses[person.houseId]
  const housePrestige = house ? house.legacyPrestige : 0

  // Find best office role bonus via officeIndex
  const officeIds = state.officeIndex.byHolderPerson[personId as string] ?? []
  let roleBonus = 0
  for (const officeId of officeIds) {
    const office = state.officeAssignments[officeId]
    if (!office || !office.active) continue
    const bonus = OFFICE_BONUS[office.role] ?? 0
    if (bonus > roleBonus) roleBonus = bonus
  }

  const recentInvolvement = recentInvolvementCounts.get(personId) ?? 0

  return (
    roleBonus +
    housePrestige * 0.3 +
    person.legacyPrestige +
    (getRoleScore(state, personId, 'governance') / 10) * 3 +
    (getRoleScore(state, personId, 'warCommand') / 10) * 3 +
    person.traits.ambition * 20 +
    recentInvolvement * 5
  )
}
