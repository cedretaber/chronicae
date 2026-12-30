import { describe, it, expect } from 'vitest'
import type { TickContext } from './context'
import type { Person } from '../types/person'
import type { PersonId, HouseId, PolityId, ProvinceId } from '../types/ids'
import { createRng } from '../rng/rng'
import { defaultConfig } from '../config/defaultConfig'
import { maybeSplitHouseAfterSuccession } from './houseSplitSystem'
import type { SplitInput } from './houseSplitSystem'
import { createOfficeAssignment } from '../mutations/officeMutations'
import {
  bindProvinceToHouseViaPolity,
  makeEmptyV016State,
  withHouse,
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
  childIds: PersonId[] = [],
  spouseId?: PersonId,
  fatherId?: PersonId,
  motherId?: PersonId,
): Person {
  const person: Person = {
    id,
    nameKey,
    sex,
    age,
    lifeStage: 'young_adulthood',
    alive,
    houseId,
    childIds,
    birthStatus,
    abilities: DEFAULT_ABILITIES,
    aptitudes: DEFAULT_ABILITIES,
    traits: { ambition, caution: 0.5 },
    legacyPrestige,
    wealth: 0,
    attitudes: {},
  }
  if (spouseId !== undefined) person.spouseId = spouseId
  if (fatherId !== undefined) person.fatherId = fatherId
  if (motherId !== undefined) person.motherId = motherId
  return person
}

function makeSplitTestCtx(config: typeof defaultConfig): TickContext {
  const houseId = 'h-0' as HouseId
  const polityId = 'dp-0' as PolityId

  const persons: Record<PersonId, Person> = {}
  persons['pe-0' as PersonId] = makePerson('pe-0' as PersonId, 'Head', 30, true, houseId, 0.5, 10)
  persons['pe-1' as PersonId] = makePerson(
    'pe-1' as PersonId,
    'Splitter',
    25,
    true,
    houseId,
    0.9,
    80,
  )
  persons['pe-2' as PersonId] = makePerson(
    'pe-2' as PersonId,
    'Member2',
    30,
    true,
    houseId,
    0.5,
    10,
  )

  const provinceIds: ProvinceId[] = []
  for (let i = 0; i < 5; i++) {
    provinceIds.push(`p-${i}` as ProvinceId)
  }

  let state = makeEmptyV016State()
  state = { ...state, currentYear: 10, currentWeekOfYear: 6, absoluteWeek: 525 }
  for (let i = 0; i < provinceIds.length; i++) {
    state = withProvince(state, provinceIds[i] as ProvinceId, {
      nameKey: `province_${i}`,
      x: i,
      y: i,
    })
  }
  state = withHouse(state, houseId, {
    nameKey: 'H0',
    memberIds: ['pe-0' as PersonId, 'pe-1' as PersonId, 'pe-2' as PersonId],
    legacyPrestige: 50,
    wealth: 100,
    seatProvinceId: provinceIds[0] ?? ('' as ProvinceId),
  })
  state = withPolity(state, polityId, {
    ownerHouseId: houseId,
    treasury: 100,
    legacyPrestige: 50,
    adminPower: 50,
    capitalProvinceId: provinceIds[0] ?? ('' as ProvinceId),
  })
  for (const provId of provinceIds) {
    state = bindProvinceToHouseViaPolity(state, provId, polityId, houseId)
  }
  state = { ...state, persons: { ...state.persons, ...persons } }

  return {
    state,
    rng: createRng('split-deterministic'),
    config,
    events: [],
    nextEventIndex: 0,
    deathsThisTick: [],
    deathRolesThisTick: {},
    nextPersonIndex: 3,
    nextHouseIndex: 0,
    nextPolityIndex: 0,
  }
}

function makeSplitCtx(
  _cohesion: number,
  memberCount: number,
  provinceCount: number,
  houseSplitEnabled: boolean = true,
): TickContext {
  const houseId = 'h-0' as HouseId
  const polityId = 'dp-0' as PolityId

  const persons: Record<PersonId, Person> = {}
  const memberIds: PersonId[] = []

  for (let i = 0; i < memberCount; i++) {
    const pid = `pe-${i}` as PersonId
    persons[pid] = makePerson(pid, `Member${i}`, 30, true, houseId, 0.5, 10)
    memberIds.push(pid)
  }

  const provinceIds: ProvinceId[] = []
  for (let i = 0; i < provinceCount; i++) {
    provinceIds.push(`p-${i}` as ProvinceId)
  }

  const config = { ...defaultConfig, houseSplitEnabled }

  let state = makeEmptyV016State()
  state = { ...state, currentYear: 10, currentWeekOfYear: 6, absoluteWeek: 525 }
  for (let i = 0; i < provinceCount; i++) {
    state = withProvince(state, provinceIds[i] as ProvinceId, {
      nameKey: `province_${i}`,
      x: i,
      y: i,
    })
  }
  state = withHouse(state, houseId, {
    nameKey: 'H0',
    memberIds,
    legacyPrestige: 50,
    wealth: 100,
    seatProvinceId: provinceIds[0] ?? ('' as ProvinceId),
  })
  state = withPolity(state, polityId, {
    ownerHouseId: houseId,
    treasury: 100,
    legacyPrestige: 50,
    adminPower: 50,
    capitalProvinceId: provinceIds[0] ?? ('' as ProvinceId),
  })
  for (const provId of provinceIds) {
    state = bindProvinceToHouseViaPolity(state, provId, polityId, houseId)
  }
  state = { ...state, persons: { ...state.persons, ...persons } }

  return {
    state,
    rng: createRng('split-test'),
    config,
    events: [],
    nextEventIndex: 0,
    deathsThisTick: [],
    deathRolesThisTick: {},
    nextPersonIndex: memberCount,
    nextHouseIndex: 0,
    nextPolityIndex: 0,
  }
}

describe('maybeSplitHouseAfterSuccession', () => {
  it('no split when houseSplitEnabled is false', () => {
    const ctx = makeSplitCtx(10, 3, 5, false)
    const input: SplitInput = {
      houseId: 'h-0' as HouseId,
      successorId: 'pe-0' as PersonId,
      splitCandidates: [{ person: ctx.state.persons['pe-1' as PersonId]!, score: 50 }],
    }

    const result = maybeSplitHouseAfterSuccession(ctx, input)

    expect(result.events.filter((e) => e.type === 'HOUSE_SPLIT').length).toBe(0)
    const house = result.state.houses['h-0' as HouseId]
    expect(house?.cadetHouseIds.length).toBe(0)
  })

  it('no split when not enough provinces', () => {
    const ctx = makeSplitCtx(10, 3, 1)
    const input: SplitInput = {
      houseId: 'h-0' as HouseId,
      successorId: 'pe-0' as PersonId,
      splitCandidates: [{ person: ctx.state.persons['pe-1' as PersonId]!, score: 50 }],
    }

    const result = maybeSplitHouseAfterSuccession(ctx, input)

    expect(result.events.filter((e) => e.type === 'HOUSE_SPLIT').length).toBe(0)
  })

  it('no split when house cohesion >= threshold', () => {
    const ctx = makeSplitCtx(60, 3, 5)
    const input: SplitInput = {
      houseId: 'h-0' as HouseId,
      successorId: 'pe-0' as PersonId,
      splitCandidates: [{ person: ctx.state.persons['pe-1' as PersonId]!, score: 50 }],
    }

    const result = maybeSplitHouseAfterSuccession(ctx, input)

    expect(result.events.filter((e) => e.type === 'HOUSE_SPLIT').length).toBe(0)
  })

  it('split occurs when all conditions met with very high split chance', () => {
    const highSplitConfig = {
      ...defaultConfig,
      houseSplitEnabled: true,
      baseHouseSplitChance: 1.0,
      minProvincesForHouseSplit: 3,
      houseSplitCohesionThreshold: 60,
    }

    const ctx = makeSplitTestCtx(highSplitConfig)
    const persons = ctx.state.persons

    const input: SplitInput = {
      houseId: 'h-0' as HouseId,
      successorId: 'pe-0' as PersonId,
      splitCandidates: [{ person: persons['pe-1' as PersonId]!, score: 50 }],
    }

    const result = maybeSplitHouseAfterSuccession(ctx, input)

    const splitEvents = result.events.filter((e) => e.type === 'HOUSE_SPLIT')
    expect(splitEvents.length).toBeGreaterThan(0)

    const crisisEvents = result.events.filter((e) => e.type === 'SUCCESSION_CRISIS')
    expect(crisisEvents.length).toBeGreaterThan(0)

    const cadetEvents = result.events.filter((e) => e.type === 'CADET_HOUSE_FOUNDED')
    expect(cadetEvents.length).toBeGreaterThan(0)
  })

  it('no split when cooldown is active', () => {
    const highSplitConfig = {
      ...defaultConfig,
      houseSplitEnabled: true,
      baseHouseSplitChance: 1.0,
      minProvincesForHouseSplit: 3,
      houseSplitCohesionThreshold: 60,
      houseSplitCooldownWeeks: 48,
    }

    const ctx = makeSplitTestCtx(highSplitConfig)
    const houseId = 'h-0' as HouseId
    const house = ctx.state.houses[houseId]!
    const stateWithCooldown = {
      ...ctx.state,
      houses: {
        ...ctx.state.houses,
        [houseId]: { ...house, lastSplitWeek: ctx.state.absoluteWeek },
      },
    }
    const ctxWithCooldown = { ...ctx, state: stateWithCooldown }
    const persons = ctxWithCooldown.state.persons

    const input: SplitInput = {
      houseId: 'h-0' as HouseId,
      successorId: 'pe-0' as PersonId,
      splitCandidates: [{ person: persons['pe-1' as PersonId]!, score: 50 }],
    }

    const result = maybeSplitHouseAfterSuccession(ctxWithCooldown, input)
    expect(result.events.filter((e) => e.type === 'HOUSE_SPLIT').length).toBe(0)
  })

  it('splitter moves to new house', () => {
    const highSplitConfig = {
      ...defaultConfig,
      houseSplitEnabled: true,
      baseHouseSplitChance: 1.0,
      minProvincesForHouseSplit: 3,
      houseSplitCohesionThreshold: 60,
    }

    const ctx = makeSplitTestCtx(highSplitConfig)
    const persons = ctx.state.persons

    const input: SplitInput = {
      houseId: 'h-0' as HouseId,
      successorId: 'pe-0' as PersonId,
      splitCandidates: [{ person: persons['pe-1' as PersonId]!, score: 50 }],
    }

    const result = maybeSplitHouseAfterSuccession(ctx, input)

    const newHouseIds = Object.keys(result.state.houses).filter((k) => {
      if (k === 'h-0') return false
      const h = result.state.houses[k as HouseId]
      return h !== undefined && h.kind !== 'system'
    })
    expect(newHouseIds.length).toBeGreaterThan(0)

    const newHouseId = newHouseIds[0] as HouseId
    const newHouse = result.state.houses[newHouseId]
    const houseOrgKey = `house:${newHouseId}` as const
    const officeIds = result.state.officeIndex.byOrganization[houseOrgKey] ?? []
    const leaderOffice = officeIds
      .map((id) => result.state.officeAssignments[id])
      .find((o) => o?.active && o.role === 'leader')
    expect(leaderOffice?.holderPersonId).toBe('pe-1' as PersonId)
    expect(newHouse?.memberIds).toContain('pe-1' as PersonId)
  })

  it('HOUSE_SPLIT event has correct fields', () => {
    const highSplitConfig = {
      ...defaultConfig,
      houseSplitEnabled: true,
      baseHouseSplitChance: 1.0,
      minProvincesForHouseSplit: 3,
      houseSplitCohesionThreshold: 60,
    }

    const ctx = makeSplitTestCtx(highSplitConfig)
    const persons = ctx.state.persons

    const input: SplitInput = {
      houseId: 'h-0' as HouseId,
      successorId: 'pe-0' as PersonId,
      splitCandidates: [{ person: persons['pe-1' as PersonId]!, score: 50 }],
    }

    const result = maybeSplitHouseAfterSuccession(ctx, input)

    const splitEvents = result.events.filter((e) => e.type === 'HOUSE_SPLIT')
    expect(splitEvents.length).toBeGreaterThan(0)

    const event = splitEvents[0]!
    expect(event.importance).toBe('major')
    expect(event.entityRefs.some((r) => r.kind === 'person' && r.id === ('pe-1' as PersonId))).toBe(
      true,
    )
    expect(event.entityRefs.some((r) => r.kind === 'house' && r.id === ('h-0' as HouseId))).toBe(
      true,
    )
    expect(event.entityRefs.some((r) => r.kind === 'polity' && r.id === ('dp-0' as PolityId))).toBe(
      true,
    )
  })
})

describe('分家時の本家の扱い (v0.69)', () => {
  it('本拠地は動かず、分家した者は本家の役職を失う', () => {
    const config = {
      ...defaultConfig,
      houseSplitEnabled: true,
      baseHouseSplitChance: 1.0,
      minProvincesForHouseSplit: 3,
      houseSplitCohesionThreshold: 60,
    }
    const base = makeSplitTestCtx(config)
    const houseId = 'h-0' as HouseId
    const splitterId = 'pe-1' as PersonId
    // 分割対象に選ばれる末尾の province を本家の本拠地にする。
    const seat = 'p-4' as ProvinceId
    let state = {
      ...base.state,
      houses: {
        ...base.state.houses,
        [houseId]: { ...base.state.houses[houseId]!, seatProvinceId: seat },
      },
    }
    state = createOfficeAssignment(state, { kind: 'house', id: houseId }, 'advisor', splitterId)

    const result = maybeSplitHouseAfterSuccession(
      { ...base, state },
      {
        houseId,
        successorId: 'pe-0' as PersonId,
        splitCandidates: [{ person: state.persons[splitterId]!, score: 50 }],
      },
    )

    const newHouseId = result.state.persons[splitterId]!.houseId
    expect(newHouseId).not.toBe(houseId)
    expect(result.state.houses[houseId]!.seatProvinceId).toBe(seat)
    const offices = (result.state.officeIndex.byHolderPerson[splitterId] ?? []).map(
      (id) => result.state.officeAssignments[id]!.organization.id,
    )
    expect(offices).toEqual([newHouseId])
  })
})
