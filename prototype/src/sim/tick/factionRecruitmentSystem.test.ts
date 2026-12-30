import { describe, expect, it } from 'vitest'
import { createRng } from '../rng/rng'
import { defaultConfig } from '../config/defaultConfig'
import { runFactionRecruitmentSystem } from './factionRecruitmentSystem'
import { createFaction } from '../mutations/factionMutations'
import { appointHoldingBailiff, vacateHoldingBailiff } from '../mutations/provinceOfficeMutations'
import {
  createHouseId,
  createPersonId,
  createFactionId,
  createFactionMembershipId,
  createProvinceId,
  createPolityId,
  createOfficeAssignmentId,
} from '../types/ids'
import type { PersonId, ProvinceId, PolityId, HouseId } from '../types/ids'
import type { TickContext } from './context'
import type { WorldState } from '../types/world'
import type { Faction, FactionMembership } from '../types/faction'
import type { OfficeAssignment } from '../types/office'
import {
  makeEmptyV016State,
  withHouse,
  withPerson,
  withPolity,
  withProvince,
  bindProvinceToHouseViaPolity,
} from '../testFixtures'

function makeHouseless(state: WorldState, personId: PersonId): WorldState {
  const p = state.persons[personId]
  if (!p) return state
  const copy: Record<string, unknown> = { ...p }
  delete copy['houseId']
  return { ...state, persons: { ...state.persons, [personId]: copy as typeof p } }
}

function makeCtx(state: WorldState, overrides?: Partial<Pick<TickContext, 'config'>>): TickContext {
  return {
    state,
    rng: createRng('faction-recruitment-test'),
    config: overrides?.config ?? defaultConfig,
    events: [],
    nextEventIndex: 0,
    nextPersonIndex: 0,
    nextHouseIndex: 0,
    nextPolityIndex: 0,
    deathsThisTick: [],
    deathRolesThisTick: {},
  }
}

function buildBaseState(): {
  state: WorldState
  leaderId: PersonId
  provinceId: ProvinceId
  polityId: PolityId
  houseId: HouseId
} {
  const leaderId = createPersonId('pe', 0)
  const provinceId = createProvinceId('p', 0)
  const polityId = createPolityId('dp', 0)
  const houseId = createHouseId('dh', 0)

  let state = makeEmptyV016State()
  state = { ...state, currentYear: 1444, absoluteWeek: 69312, currentWeekOfYear: 1 }
  state = withProvince(state, provinceId, { nameKey: 'Province0' })
  state = withHouse(state, houseId, {
    nameKey: 'House0',
    memberIds: [leaderId],
    seatProvinceId: provinceId,
  })
  state = withPolity(state, polityId, {
    ownerHouseId: houseId,
    capitalProvinceId: provinceId,
  })
  state = bindProvinceToHouseViaPolity(state, provinceId, polityId, houseId)
  state = withPerson(state, leaderId, { nameKey: 'Leader', houseId, wealth: 1000, alive: true })

  return { state, leaderId, provinceId, polityId, houseId }
}

function addFaction(
  state: WorldState,
  factionId: import('../types/ids').FactionId,
  leaderPersonId: PersonId,
): { state: WorldState; faction: Faction } {
  const faction: Faction = {
    id: factionId,
    leaderPersonId,
    polityId: createPolityId('dp', 0),
    active: true,
    foundingWeek: 69312,
  }
  const membership: FactionMembership = {
    id: createFactionMembershipId(0),
    factionId,
    personId: leaderPersonId,
    active: true,
    joinedWeek: 69312,
    lastActiveWeek: 69312,
  }
  const newIndex: import('../types/faction').FactionIndex = {
    byLeader: { ...state.factionIndex.byLeader, [leaderPersonId]: [factionId] },
    byMember: { ...state.factionIndex.byMember, [leaderPersonId]: [createFactionMembershipId(0)] },
    byPolity: { ...state.factionIndex.byPolity, [createPolityId('dp', 0)]: [factionId] },
    byParent: { ...state.factionIndex.byParent },
  }
  return {
    state: {
      ...state,
      factions: { ...state.factions, [factionId]: faction },
      factionMemberships: {
        ...state.factionMemberships,
        [createFactionMembershipId(0)]: membership,
      },
      factionIndex: newIndex,
    },
    faction,
  }
}

describe('runFactionRecruitmentSystem', () => {
  // WI-2: idle トラッカー sweep が常に走るため厳密な state identity は成立しなくなった
  // (housed 成人の leader に idleSinceWeek が付く)。「募集が発生しない」= membership 不変で検証する。
  it('no factions → no recruitment (membership unchanged)', () => {
    const { state } = buildBaseState()
    const week12State: WorldState = { ...state, currentWeekOfYear: 12 }
    const ctx = makeCtx(week12State)
    const result = runFactionRecruitmentSystem(ctx)

    expect(Object.keys(result.state.factionMemberships).length).toBe(0)
    expect(result.state.factions).toBe(week12State.factions)
  })

  it('no active factions → no recruitment (membership unchanged)', () => {
    const { state } = buildBaseState()
    const ctx = makeCtx(state)
    const result = runFactionRecruitmentSystem(ctx)

    expect(Object.keys(result.state.factionMemberships).length).toBe(0)
    expect(result.state.factions).toBe(state.factions)
  })

  it('active faction + leader with sufficient wealth + 1 candidate → candidate added to faction', () => {
    const { state, leaderId } = buildBaseState()
    const factionId = createFactionId(0)

    // Houseless candidate
    const candidateId = createPersonId('pe', 1)
    let s = withPerson(state, candidateId, {
      nameKey: 'Candidate',
      houseId: createHouseId('h', 99),
      wealth: 50,
      alive: true,
      age: 25,
      legacyPrestige: 10,
    })
    s = makeHouseless(s, candidateId)

    // Add faction
    const { state: s2 } = addFaction(s, factionId, leaderId)

    const ctx = makeCtx(s2)
    const result = runFactionRecruitmentSystem(ctx)

    // Candidate should be recruited
    const membership = result.state.factionIndex.byMember[candidateId]
    expect(membership).toBeDefined()
    expect(membership!.length).toBeGreaterThan(0)

    // Leader wealth should decrease
    const leaderPerson = result.state.persons[leaderId]!
    expect(leaderPerson.wealth).toBeLessThan(1000)

    // Candidate wealth should increase (signing bonus)
    const candidatePerson = result.state.persons[candidateId]!
    expect(candidatePerson.wealth).toBeGreaterThan(50)

    // Attitude keys should be created both directions
    const leaderToCandKey = `person:${candidateId}`
    const candToLeaderKey = `person:${leaderId}`
    expect(leaderPerson.attitudes[leaderToCandKey]).toBeDefined()
    expect(candidatePerson.attitudes[candToLeaderKey]).toBeDefined()

    // PERSON_RECRUITED_TO_FACTION event should be emitted
    const recruitedEvents = result.events.filter((e) => e.type === 'PERSON_RECRUITED_TO_FACTION')
    expect(recruitedEvents.length).toBeGreaterThan(0)
  })

  it('leader.wealth too low for cost → no recruitment', () => {
    const { state, leaderId } = buildBaseState()
    const factionId = createFactionId(0)

    const candidateId = createPersonId('pe', 1)
    let s = withPerson(state, candidateId, {
      nameKey: 'Candidate',
      houseId: createHouseId('h', 99),
      wealth: 50,
      alive: true,
      age: 25,
      legacyPrestige: 10,
    })
    s = makeHouseless(s, candidateId)

    // Make leader very poor
    const leaderPerson = s.persons[leaderId]!
    s = {
      ...s,
      persons: { ...s.persons, [leaderId]: { ...leaderPerson, wealth: 1 } },
    }

    const { state: s2 } = addFaction(s, factionId, leaderId)

    const ctx = makeCtx(s2)
    const result = runFactionRecruitmentSystem(ctx)

    // Candidate should NOT be recruited
    const membership = result.state.factionIndex.byMember[candidateId]
    expect(membership).toBeUndefined()

    // Leader wealth should be unchanged
    expect(result.state.persons[leaderId]?.wealth).toBe(1)
  })

  it('candidate already in another faction → skipped', () => {
    const { state, leaderId } = buildBaseState()
    const factionId = createFactionId(0)

    const candidateId = createPersonId('pe', 1)
    let s = withPerson(state, candidateId, {
      nameKey: 'Candidate',
      houseId: createHouseId('h', 99),
      wealth: 50,
      alive: true,
      age: 25,
      legacyPrestige: 10,
    })
    s = makeHouseless(s, candidateId)

    const { state: s2 } = addFaction(s, factionId, leaderId)

    // Add candidate to another faction
    const otherFactionId = createFactionId(1)
    const otherFaction: Faction = {
      id: otherFactionId,
      leaderPersonId: candidateId,
      polityId: createPolityId('c', 0),
      active: true,
      foundingWeek: 69312,
    }
    const otherMembership: FactionMembership = {
      id: createFactionMembershipId(1),
      factionId: otherFactionId,
      personId: candidateId,
      active: true,
      joinedWeek: 69312,
      lastActiveWeek: 69312,
    }
    const s3: WorldState = {
      ...s2,
      factions: { ...s2.factions, [otherFactionId]: otherFaction },
      factionMemberships: {
        ...s2.factionMemberships,
        [createFactionMembershipId(1)]: otherMembership,
      },
      factionIndex: {
        ...s2.factionIndex,
        byLeader: { ...s2.factionIndex.byLeader, [candidateId]: [otherFactionId] },
        byMember: { ...s2.factionIndex.byMember, [candidateId]: [createFactionMembershipId(1)] },
      },
    }

    const ctx = makeCtx(s3)
    const result = runFactionRecruitmentSystem(ctx)

    // Candidate should NOT be recruited to the first faction
    const existingMembership = result.state.factionIndex.byMember[candidateId]
    // Should still only have the original membership
    expect(existingMembership?.length).toBe(1)
  })

  it('candidate already holds an active office → skipped', () => {
    const { state, leaderId } = buildBaseState()
    const factionId = createFactionId(0)

    const candidateId = createPersonId('pe', 1)
    let s = withPerson(state, candidateId, {
      nameKey: 'Candidate',
      houseId: createHouseId('h', 99),
      wealth: 50,
      alive: true,
      age: 25,
      legacyPrestige: 10,
    })
    s = makeHouseless(s, candidateId)

    const { state: s2 } = addFaction(s, factionId, leaderId)

    // Give candidate an active office
    const officeId = createOfficeAssignmentId(0)
    const office: OfficeAssignment = {
      id: officeId,
      organization: { kind: 'polity', id: createPolityId('dp', 0) },
      role: 'administrator',
      holderPersonId: candidateId,
      active: true,
      startYear: 1444,
      slotIndex: 0,
      unpaidCount: 0,
    }
    const s3: WorldState = {
      ...s2,
      officeAssignments: { ...s2.officeAssignments, [officeId]: office },
      officeIndex: {
        ...s2.officeIndex,
        byOrganization: {
          ...s2.officeIndex.byOrganization,
          [`polity:${createPolityId('dp', 0)}`]: [officeId],
        },
        byHolderPerson: {
          ...s2.officeIndex.byHolderPerson,
          [candidateId]: [officeId],
        },
      },
    }

    const ctx = makeCtx(s3)
    const result = runFactionRecruitmentSystem(ctx)

    // Candidate should NOT be recruited (has active office)
    const membership = result.state.factionIndex.byMember[candidateId]
    expect(membership).toBeUndefined()
  })
})

describe('勧誘の支払いと在職判定 (v0.69)', () => {
  function addHouselessCandidate(state: WorldState, id: PersonId): WorldState {
    const s = withPerson(state, id, {
      nameKey: 'Candidate',
      houseId: createHouseId('h', 99),
      wealth: 50,
      age: 25,
      legacyPrestige: 10,
    })
    return makeHouseless(s, id)
  }

  it('先の派閥に加入した候補へ、後の派閥は支払わない', () => {
    const { state, leaderId, polityId, houseId } = buildBaseState()
    const leader2Id = createPersonId('pe', 1)
    const candidateId = createPersonId('pe', 2)
    let s = withPerson(state, leader2Id, { nameKey: 'Leader2', houseId, wealth: 1000 })
    s = addHouselessCandidate(s, candidateId)
    let ctx = makeCtx(s)
    for (const id of [leaderId, leader2Id]) {
      const made = createFaction(ctx, { leaderPersonId: id, polityId, week: s.absoluteWeek })
      if (!made.ok) throw new Error('unexpected')
      ctx = made.value.ctx
    }

    const result = runFactionRecruitmentSystem(ctx)

    const recruited = result.events.filter((e) => e.type === 'PERSON_RECRUITED_TO_FACTION')
    expect(recruited).toHaveLength(1)
    const paid = [leaderId, leader2Id].filter((id) => result.state.persons[id]!.wealth < 1000)
    expect(paid).toHaveLength(1)
  })

  it('在任中の代官は勧誘プールに入らない', () => {
    const { state, leaderId, provinceId, polityId } = buildBaseState()
    const bailiffId = createPersonId('pe', 1)
    let s = addHouselessCandidate(state, bailiffId)
    s = addFaction(s, createFactionId(0), leaderId).state
    const holdingId = s.provinces[provinceId]!.holdingIds[0]!
    s = vacateHoldingBailiff(s, holdingId)
    s = appointHoldingBailiff(s, {
      holdingId,
      holderPersonId: bailiffId,
      appointingPolityId: polityId,
      week: s.absoluteWeek,
    }).state

    const result = runFactionRecruitmentSystem(makeCtx(s))

    expect(result.state.factionIndex.byMember[bailiffId] ?? []).toEqual([])
    expect(result.state.persons[bailiffId]?.idleSinceWeek).toBeUndefined()
  })
})
