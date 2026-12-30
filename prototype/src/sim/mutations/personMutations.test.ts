import { describe, expect, it } from 'vitest'
import type { HouseId, PersonId, PolityId } from '../types/ids'
import type { OfficeRole, OrganizationRef } from '../types/office'
import type { WorldState } from '../types/world'
import { getHouseLeader } from '../selectors/officeSelectors'
import { makeEmptyV016State, withHouse, withHouseLeader, withPerson } from '../testFixtures'
import { createOfficeAssignment } from './officeMutations'
import { markPersonDead, movePersonToHouse } from './personMutations'

const oldHouseId = 'dh-0' as HouseId
const newHouseId = 'dh-1' as HouseId
const headId = 'pe-0' as PersonId
const memberId = 'pe-1' as PersonId

function makeState(): WorldState {
  let state = makeEmptyV016State()
  state = withHouse(state, oldHouseId)
  state = withHouse(state, newHouseId)
  state = withPerson(state, headId, { houseId: oldHouseId })
  state = withPerson(state, memberId, { houseId: oldHouseId })
  return withHouseLeader(state, oldHouseId, headId)
}

function rolesOf(state: WorldState, personId: PersonId): [OrganizationRef, OfficeRole][] {
  return (state.officeIndex.byHolderPerson[personId] ?? []).map((id) => {
    const office = state.officeAssignments[id]!
    return [office.organization, office.role]
  })
}

describe('markPersonDead: 前当主の記録 (v0.69)', () => {
  it('当主の死亡時だけ lastDeceasedLeaderId を更新する', () => {
    const afterHead = markPersonDead(makeState(), headId)
    if (!afterHead.ok) throw new Error('unexpected')
    expect(afterHead.value.houses[oldHouseId]?.lastDeceasedLeaderId).toBe(headId)

    // 後から当主でない者が死んでも、deceasedMemberIds の末尾に引きずられない。
    const afterMember = markPersonDead(afterHead.value, memberId)
    if (!afterMember.ok) throw new Error('unexpected')
    expect(afterMember.value.houses[oldHouseId]?.deceasedMemberIds).toEqual([headId, memberId])
    expect(afterMember.value.houses[oldHouseId]?.lastDeceasedLeaderId).toBe(headId)
  })
})

describe('movePersonToHouse: 旧家役職の失効 (v0.69)', () => {
  it('旧家の役職だけを失い、polity の役職は維持する', () => {
    const polityRef = { kind: 'polity', id: 'dp-0' as PolityId } as const
    let state = makeState()
    state = createOfficeAssignment(state, { kind: 'house', id: oldHouseId }, 'advisor', memberId)
    state = createOfficeAssignment(state, polityRef, 'advisor', memberId)

    const moved = movePersonToHouse(state, memberId, newHouseId)
    if (!moved.ok) throw new Error('unexpected')
    expect(rolesOf(moved.value, memberId)).toEqual([[polityRef, 'advisor']])
    expect(moved.value.houses[newHouseId]?.memberIds).toContain(memberId)
    // 旧家に残る当主の役職には影響しない。
    expect(getHouseLeader(moved.value, oldHouseId)).toBe(headId)
  })

  it('当主が移ると旧家は当主不在になり、次の継承処理の対象になる', () => {
    const moved = movePersonToHouse(makeState(), headId, newHouseId)
    if (!moved.ok) throw new Error('unexpected')
    expect(getHouseLeader(moved.value, oldHouseId)).toBeUndefined()
  })
})
