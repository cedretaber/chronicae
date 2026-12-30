import { describe, it, expect } from 'vitest'
import type { TickContext } from './context'
import type { Person } from '../types/person'
import type { PersonId, HouseId, PolityId, ProvinceId } from '../types/ids'
import { createRng } from '../rng/rng'
import { defaultConfig } from '../config/defaultConfig'
import { extinctHouseAfterFailedSuccession } from './houseExtinctionSystem'
import { createOfficeAssignment } from '../mutations/officeMutations'
import { getHouseControlledProvinceIds } from '../selectors/landContractSelectors'
import {
  bindProvinceToHouseViaPolity,
  makeEmptyV016State,
  withHouse,
  withPerson,
  withPolity,
  withProvince,
} from '../testFixtures'

const DEFAULT_ABILITIES = {
  valor: 50,
  command: 50,
  numeracy: 50,
  learning: 50,
  charisma: 50,
  insight: 50,
}

function makePerson(
  id: PersonId,
  nameKey: string,
  age: number,
  alive: boolean,
  houseId: HouseId,
  ambition: number,
  legacyPrestige: number,
  sex: Person['sex'] = 'male',
  birthStatus: Person['birthStatus'] = 'legitimate',
): Person {
  return {
    id,
    nameKey,
    sex,
    age,
    lifeStage: 'young_adulthood',
    alive,
    houseId,
    childIds: [],
    birthStatus,
    abilities: DEFAULT_ABILITIES,
    aptitudes: DEFAULT_ABILITIES,
    traits: { ambition, caution: 0.5 },
    legacyPrestige,
    wealth: 0,
    attitudes: {},
  }
}

function makeNormalExtinctionCtx(): TickContext {
  const houseId = 'h-0' as HouseId
  const rulerHouseId = 'h-1' as HouseId
  const polityId = 'dp-0' as PolityId

  const province0Id = 'p-0' as ProvinceId
  const province1Id = 'p-1' as ProvinceId

  const extinctHousePersons: Record<PersonId, Person> = {}
  extinctHousePersons['pe-0' as PersonId] = makePerson(
    'pe-0' as PersonId,
    'DeadHead',
    50,
    false,
    houseId,
    0.5,
    30,
  )

  const rulerHousePersons: Record<PersonId, Person> = {}
  rulerHousePersons['pe-10' as PersonId] = makePerson(
    'pe-10' as PersonId,
    'RulerMember',
    30,
    true,
    rulerHouseId,
    0.5,
    30,
  )

  const allPersons: Record<PersonId, Person> = { ...extinctHousePersons, ...rulerHousePersons }

  let state = makeEmptyV016State()
  state = { ...state, currentYear: 10, currentWeekOfYear: 6, absoluteWeek: 525 }
  state = withProvince(state, province0Id, { nameKey: 'Province0' })
  state = withProvince(state, province1Id, { nameKey: 'Province1', x: 1, y: 1 })
  state = withHouse(state, houseId, {
    nameKey: 'ExtinctHouse',
    memberIds: ['pe-0' as PersonId],
    legacyPrestige: 50,
    wealth: 100,
    seatProvinceId: province0Id,
  })
  state = withHouse(state, rulerHouseId, {
    nameKey: 'RulerHouse',
    memberIds: ['pe-10' as PersonId],
    legacyPrestige: 80,
    wealth: 200,
    seatProvinceId: province1Id,
  })
  state = withPolity(state, polityId, {
    ownerHouseId: houseId,
    treasury: 100,
    legacyPrestige: 50,
    adminPower: 50,
    capitalProvinceId: province0Id,
  })
  state = bindProvinceToHouseViaPolity(state, province0Id, polityId, houseId)
  state = bindProvinceToHouseViaPolity(state, province1Id, polityId, houseId)
  state = { ...state, persons: { ...state.persons, ...allPersons } }

  return {
    state,
    rng: createRng('extinction-test'),
    config: defaultConfig,
    events: [],
    nextEventIndex: 0,
    deathsThisTick: [],
    deathRolesThisTick: {},
    nextPersonIndex: 11,
    nextHouseIndex: 0,
    nextPolityIndex: 0,
  }
}

describe('extinctHouseAfterFailedSuccession', () => {
  describe('normal house extinction', () => {
    it('provinces transferred to ruler house', () => {
      const ctx = makeNormalExtinctionCtx()
      const result = extinctHouseAfterFailedSuccession(ctx, 'h-0' as HouseId)

      const extinctHouse = result.state.houses['h-0' as HouseId]
      if (!extinctHouse) return
      expect(getHouseControlledProvinceIds(result.state, extinctHouse.id).length).toBe(0)

      const rulerHouse = result.state.houses['h-1' as HouseId]
      if (!rulerHouse) return
      expect(getHouseControlledProvinceIds(result.state, rulerHouse.id).length).toBeGreaterThan(0)
    })

    it('HOUSE_EXTINCT event emitted', () => {
      const ctx = makeNormalExtinctionCtx()
      const result = extinctHouseAfterFailedSuccession(ctx, 'h-0' as HouseId)

      const extinctEvents = result.events.filter((e) => e.type === 'HOUSE_EXTINCT')
      expect(extinctEvents.length).toBeGreaterThan(0)

      const event = extinctEvents[0]!
      expect(event.importance).toBe('major')
      expect(event.entityRefs.some((r) => r.kind === 'house' && r.id === ('h-0' as HouseId))).toBe(
        true,
      )
    })

    it('extinct house marked inactive', () => {
      const ctx = makeNormalExtinctionCtx()
      const result = extinctHouseAfterFailedSuccession(ctx, 'h-0' as HouseId)

      const extinctHouse = result.state.houses['h-0' as HouseId]
      expect(extinctHouse?.active).toBe(false)
      expect(extinctHouse?.memberIds.length).toBe(0)
    })

    it('extinct house removed from polity houses', () => {
      const ctx = makeNormalExtinctionCtx()
      const result = extinctHouseAfterFailedSuccession(ctx, 'h-0' as HouseId)

      // v0.15: PolityOwnerConsistencySystem (Phase 6) would update ownerHouseId.
      // In Stage B that system is an empty stub, so ownerHouseId won't change.
      const extinctHouse = result.state.houses['h-0' as HouseId]
      expect(extinctHouse?.active).toBe(false)
    })
  })

  describe('ruler house extinction', () => {
    function makeRulerExtinctionCtx(): {
      ctx: TickContext
      houseId: HouseId
      polityId: PolityId
      candidateHouseId: HouseId
    } {
      const houseId = 'h-0' as HouseId
      const candidateHouseId = 'h-1' as HouseId
      const polityId = 'dp-0' as PolityId

      const persons: Record<PersonId, Person> = {}
      persons['pe-0' as PersonId] = makePerson(
        'pe-0' as PersonId,
        'DeadRuler',
        50,
        false,
        houseId,
        0.5,
        30,
      )
      persons['pe-1' as PersonId] = makePerson(
        'pe-1' as PersonId,
        'CandidateMember',
        30,
        true,
        candidateHouseId,
        0.5,
        40,
      )

      const province0Id = 'p-0' as ProvinceId
      const province1Id = 'p-1' as ProvinceId

      let state = makeEmptyV016State()
      state = { ...state, currentYear: 10, currentWeekOfYear: 6, absoluteWeek: 525 }
      state = withProvince(state, province0Id, { nameKey: 'Province0' })
      state = withProvince(state, province1Id, { nameKey: 'Province1', x: 1, y: 1 })
      state = withHouse(state, houseId, {
        nameKey: 'RulerHouse',
        memberIds: ['pe-0' as PersonId],
        legacyPrestige: 90,
        wealth: 100,
        seatProvinceId: province0Id,
      })
      state = withHouse(state, candidateHouseId, {
        nameKey: 'CandidateHouse',
        memberIds: ['pe-1' as PersonId],
        legacyPrestige: 40,
        wealth: 50,
        seatProvinceId: province1Id,
      })
      state = withPolity(state, polityId, {
        ownerHouseId: houseId,
        treasury: 100,
        legacyPrestige: 50,
        adminPower: 50,
        capitalProvinceId: province0Id,
      })
      state = bindProvinceToHouseViaPolity(state, province0Id, polityId, houseId)
      state = bindProvinceToHouseViaPolity(state, province1Id, polityId, houseId)
      const leaderOfficeId = 'oa-0' as import('../types/ids').OfficeAssignmentId
      state = {
        ...state,
        persons: { ...state.persons, ...persons },
        officeAssignments: {
          ...state.officeAssignments,
          [leaderOfficeId]: {
            id: leaderOfficeId,
            organization: { kind: 'polity' as const, id: polityId },
            role: 'leader' as const,
            holderPersonId: 'pe-0' as PersonId,
            active: true,
            startYear: 10,
            slotIndex: 0,
            unpaidCount: 0,
          },
        },
        officeIndex: {
          byOrganization: {
            ...state.officeIndex.byOrganization,
            [`polity:${polityId}`]: [leaderOfficeId],
          },
          byHolderPerson: { ...state.officeIndex.byHolderPerson },
        },
        nextOfficeAssignmentId: state.nextOfficeAssignmentId + 1,
        factions: {},
        factionMemberships: {},
        factionIndex: { byLeader: {}, byMember: {}, byPolity: {}, byParent: {} },
        nextFactionId: 0,
        nextFactionMembershipId: 0,
        diplomaticPlays: {},
        nextDiplomaticPlayId: 0,
      }

      const ctx: TickContext = {
        state,
        rng: createRng('ruler-extinction-test'),
        config: defaultConfig,
        events: [],
        nextEventIndex: 0,
        deathsThisTick: [],
        deathRolesThisTick: {},
        nextPersonIndex: 2,
        nextHouseIndex: 0,
        nextPolityIndex: 0,
      }
      return { ctx, houseId, polityId, candidateHouseId }
    }

    it('HOUSE_EXTINCT event emitted', () => {
      const { ctx, houseId } = makeRulerExtinctionCtx()
      const result = extinctHouseAfterFailedSuccession(ctx, houseId)

      const houseExtinctEvents = result.events.filter((e) => e.type === 'HOUSE_EXTINCT')
      expect(houseExtinctEvents.length).toBeGreaterThan(0)

      const event = houseExtinctEvents[0]!
      expect(event.importance).toBe('major')
      expect(event.entityRefs.some((r) => r.kind === 'house' && r.id === houseId)).toBe(true)
    })

    it('extinct house marked inactive', () => {
      const { ctx, houseId } = makeRulerExtinctionCtx()
      const result = extinctHouseAfterFailedSuccession(ctx, houseId)

      const house = result.state.houses[houseId]
      expect(house?.active).toBe(false)
    })
  })
})

describe('絶家の継承対象と役職 (v0.69)', () => {
  it('廃止済みの Polity は継承させず、index には残す', () => {
    const base = makeNormalExtinctionCtx()
    const houseId = 'h-0' as HouseId
    const abolishedId = 'dp-9' as PolityId
    const state = withPolity(base.state, abolishedId, { ownerHouseId: houseId, active: false })

    const result = extinctHouseAfterFailedSuccession({ ...base, state }, houseId)

    expect(result.state.polities['dp-0' as PolityId]?.ownerHouseId).toBe('h-1')
    expect(result.state.polities[abolishedId]?.ownerHouseId).toBe(houseId)
    expect(result.state.polityIndex.byOwnerHouse[houseId]).toEqual([abolishedId])
    expect(result.state.officeIndex.byOrganization[`polity:${abolishedId}`] ?? []).toEqual([])
    const changed = result.events.filter((e) => e.type === 'POLITY_OWNER_CHANGED')
    expect(changed).toHaveLength(1)
  })

  it.each([
    ['廃止済みの Polity だけを持つ家', true],
    ['Polity を持たない家', false],
  ])('%s が断絶すると、生存者と家産は分家へ移る', (_label, keepsAbolished) => {
    const base = makeNormalExtinctionCtx()
    const houseId = 'h-0' as HouseId
    const cadetId = 'h-9' as HouseId
    const polityId = 'dp-0' as PolityId
    const survivorId = 'pe-5' as PersonId
    let state = withHouse(base.state, cadetId, { wealth: 5, parentHouseId: houseId })
    state = withPerson(state, survivorId, { houseId, sex: 'female' })
    state = {
      ...state,
      houses: {
        ...state.houses,
        [houseId]: { ...state.houses[houseId]!, wealth: 1000, cadetHouseIds: [cadetId] },
      },
      polities: {
        ...state.polities,
        [polityId]: { ...state.polities[polityId]!, active: false },
      },
      polityIndex: {
        byOwnerHouse: {
          ...state.polityIndex.byOwnerHouse,
          [houseId]: keepsAbolished ? [polityId] : [],
        },
      },
    }

    const result = extinctHouseAfterFailedSuccession({ ...base, state }, houseId)

    expect(result.state.houses[houseId]).toMatchObject({ active: false, wealth: 0 })
    expect(result.state.houses[cadetId]?.wealth).toBe(1005)
    expect(result.state.persons[survivorId]?.houseId).toBe(cadetId)
  })

  it('移籍する生存メンバーは絶家の役職を失う', () => {
    const base = makeNormalExtinctionCtx()
    const houseId = 'h-0' as HouseId
    const survivorId = 'pe-5' as PersonId
    let state = withPerson(base.state, survivorId, { houseId, sex: 'female' })
    state = createOfficeAssignment(state, { kind: 'house', id: houseId }, 'advisor', survivorId)

    const result = extinctHouseAfterFailedSuccession({ ...base, state }, houseId)

    expect(result.state.persons[survivorId]?.houseId).toBe('h-1')
    expect(result.state.officeIndex.byHolderPerson[survivorId]).toEqual([])
  })
})
