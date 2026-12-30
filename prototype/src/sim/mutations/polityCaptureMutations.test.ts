import { describe, expect, it } from 'vitest'
import type { WorldState } from '../types/world'
import type { HouseId, PersonId, PolityId } from '../types/ids'
import {
  makeEmptyV016State,
  withHouse,
  withHouseLeader,
  withPerson,
  withPolity,
  withPolityLeader,
} from '../testFixtures'
import { getHouseLeader } from '../selectors/officeSelectors'
import { applyPolityCapture } from './polityCaptureMutations'

const HOUSE_A = 'h-a' as HouseId
const HOUSE_B = 'h-b' as HouseId
const LEADER_A = 'pe-a-l' as PersonId
const LEADER_B = 'pe-b-l' as PersonId
const POLITY_A = 'c-a' as PolityId
const POLITY_B = 'c-b' as PolityId

// 勝者 (A: house hA / leader LEADER_A) が標的 (B: house hB / leader LEADER_B) を
// 奪取するための最小世界。B は polity:leader Office を明示的に持つ (revoke 検証のため)。
function buildState(): WorldState {
  let s = makeEmptyV016State()
  s = withHouse(s, HOUSE_A)
  s = withHouse(s, HOUSE_B)
  s = withPerson(s, LEADER_A, { houseId: HOUSE_A })
  s = withPerson(s, LEADER_B, { houseId: HOUSE_B })
  s = withHouseLeader(s, HOUSE_A, LEADER_A)
  s = withHouseLeader(s, HOUSE_B, LEADER_B)
  s = withPolity(s, POLITY_A, { ownerHouseId: HOUSE_A })
  s = withPolity(s, POLITY_B, { ownerHouseId: HOUSE_B })
  s = withPolityLeader(s, POLITY_B, LEADER_B)
  return s
}

describe('applyPolityCapture', () => {
  it('勝者の統治家が敗者 Polity の ownerHouseId になり、polityIndex.byOwnerHouse が両 slot とも更新される', () => {
    const state = buildState()
    const r = applyPolityCapture(state, { targetPolityId: POLITY_B, winnerPolityId: POLITY_A })
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.value.state.polities[POLITY_B]?.ownerHouseId).toBe(HOUSE_A)
    expect(r.value.state.polityIndex.byOwnerHouse[HOUSE_A]).toContain(POLITY_B)
    expect(r.value.state.polityIndex.byOwnerHouse[HOUSE_B] ?? []).not.toContain(POLITY_B)
  })

  it('敗者 Polity の polity:leader Office が勝者家の当主に差し替わる', () => {
    const state = buildState()
    const oldOfficeId = state.officeIndex.byOrganization[`polity:${POLITY_B}`]?.[0]
    expect(oldOfficeId).toBeDefined()

    const r = applyPolityCapture(state, { targetPolityId: POLITY_B, winnerPolityId: POLITY_A })
    expect(r.ok).toBe(true)
    if (!r.ok) return

    const nextState = r.value.state
    const newLeaderId = getHouseLeader(nextState, HOUSE_A)
    expect(newLeaderId).toBe(LEADER_A)
    expect(getHouseLeader(nextState, HOUSE_A)).toEqual(r.value.newLeaderPersonId)

    const officeIds = nextState.officeIndex.byOrganization[`polity:${POLITY_B}`] ?? []
    expect(officeIds).toHaveLength(1)
    const newOffice = officeIds[0] ? nextState.officeAssignments[officeIds[0]] : undefined
    expect(newOffice?.role).toBe('leader')
    expect(newOffice?.holderPersonId).toBe(LEADER_A)

    // 旧 leader の assignment は revoke (完全削除) されている
    if (oldOfficeId) {
      expect(nextState.officeAssignments[oldOfficeId]).toBeUndefined()
      expect(nextState.officeIndex.byHolderPerson[LEADER_B as string] ?? []).not.toContain(
        oldOfficeId,
      )
    }
  })

  it('LandContract / 敗者家の保有 holding は一切変化しない', () => {
    const state = buildState()
    const r = applyPolityCapture(state, { targetPolityId: POLITY_B, winnerPolityId: POLITY_A })
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.value.state.landContracts).toBe(state.landContracts)
    expect(r.value.state.landContractIndex).toBe(state.landContractIndex)
  })

  it('標的が commonwealth (ownerHouseId undefined) なら err', () => {
    let state = buildState()
    const commonwealthId = 'c-cw' as PolityId
    state = withPolity(state, commonwealthId, {})
    const r = applyPolityCapture(state, {
      targetPolityId: commonwealthId,
      winnerPolityId: POLITY_A,
    })
    expect(r.ok).toBe(false)
  })

  it('勝者と標的が同一 ownerHouse なら err', () => {
    let state = buildState()
    const sameOwnerPolityId = 'c-c' as PolityId
    state = withPolity(state, sameOwnerPolityId, { ownerHouseId: HOUSE_A })
    const r = applyPolityCapture(state, {
      targetPolityId: sameOwnerPolityId,
      winnerPolityId: POLITY_A,
    })
    expect(r.ok).toBe(false)
  })

  it('勝者家に生存当主がいなければ err', () => {
    // HOUSE_A に house:leader Office を貼らない = getHouseLeader が undefined を返す
    let s = makeEmptyV016State()
    s = withHouse(s, HOUSE_A)
    s = withHouse(s, HOUSE_B)
    s = withPerson(s, LEADER_B, { houseId: HOUSE_B })
    s = withHouseLeader(s, HOUSE_B, LEADER_B)
    s = withPolity(s, POLITY_A, { ownerHouseId: HOUSE_A })
    s = withPolity(s, POLITY_B, { ownerHouseId: HOUSE_B })
    s = withPolityLeader(s, POLITY_B, LEADER_B)

    const r = applyPolityCapture(s, { targetPolityId: POLITY_B, winnerPolityId: POLITY_A })
    expect(r.ok).toBe(false)
  })

  it('標的 Polity が inactive なら err', () => {
    let state = buildState()
    const b = state.polities[POLITY_B]
    if (!b) throw new Error('fixture missing POLITY_B')
    state = { ...state, polities: { ...state.polities, [POLITY_B]: { ...b, active: false } } }
    const r = applyPolityCapture(state, { targetPolityId: POLITY_B, winnerPolityId: POLITY_A })
    expect(r.ok).toBe(false)
  })
})
