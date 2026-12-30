import { describe, it, expect } from 'vitest'
import { runRealmCrisisSystem, startRealmCrisesAfterSuccession } from './realmCrisisSystem'
import { runIntegritySystem } from './integritySystem'
import type { TickContext } from './context'
import { defaultConfig } from '../config/defaultConfig'
import { createRng } from '../rng/rng'
import type { SimulationConfig } from '../config/defaultConfig'
import type { WorldState } from '../types/world'
import type { HoldingId, ProvinceId } from '../types/ids'
import { createHouseId, createPersonId, createPolityId, createProvinceId } from '../types/ids'
import {
  makeEmptyV016State,
  bindProvinceToPolity,
  withHouse,
  withHouseLeader,
  withPerson,
  withPolity,
  withPolityLeader,
  withProvince,
} from '../testFixtures'
import { createChildLandContract } from '../mutations/landContractMutations'
import { createPoliticalRight } from '../mutations/politicalRightMutations'
import { calcRealmCrisisSeverity } from '../selectors/realmCrisisSelectors'
import { getClaimableHoldingOwner } from '../selectors/landClaimSelectors'
import { getHouseLeader, getPolityLeader } from '../selectors/officeSelectors'

const EMPIRE = createPolityId('c', 0)
const FALLEN = createPolityId('c', 1)
const EMPIRE_HOUSE = createHouseId('h', 0)
const FALLEN_HOUSE = createHouseId('h', 1)
const EMPEROR = createPersonId('pe', 0)
const RIVAL = createPersonId('pe', 1)
const PRETENDER = createPersonId('pe', 2)
const LATE_EMPEROR = createPersonId('pe', 3)
const PROVINCES = Array.from({ length: 9 }, (_, i) => createProvinceId('p', i))

const abilities = (value: number) => {
  const keys = Object.keys(
    withPerson(makeEmptyV016State(), EMPEROR, { houseId: EMPIRE_HOUSE }).persons[EMPEROR]!
      .abilities,
  )
  return Object.fromEntries(keys.map((k) => [k, value])) as never
}

// 9 州が一列に並び、p-0 が首都。p-0〜p-2 が帝国の本領、p-6〜p-8 が称号だけになった国の旧領。
function makeWorld(): WorldState {
  let s = makeEmptyV016State()
  s = { ...s, absoluteWeek: 4800, currentYear: 100, currentWeekOfYear: 1 }
  PROVINCES.forEach((id, i) => {
    s = withProvince(s, id, {
      neighbors: [PROVINCES[i - 1], PROVINCES[i + 1]].filter((p): p is ProvinceId => !!p),
    })
  })
  s = withHouse(s, EMPIRE_HOUSE, {
    memberIds: [EMPEROR, RIVAL],
    seatProvinceId: PROVINCES[0]!,
    lastDeceasedLeaderId: LATE_EMPEROR,
  })
  s = withHouse(s, FALLEN_HOUSE, { memberIds: [PRETENDER], seatProvinceId: PROVINCES[8]! })
  s = withPerson(s, EMPEROR, { houseId: EMPIRE_HOUSE, age: 30, abilities: abilities(20) })
  s = withPerson(s, RIVAL, { houseId: EMPIRE_HOUSE, age: 28, abilities: abilities(20) })
  s = withPerson(s, PRETENDER, { houseId: FALLEN_HOUSE, age: 40, abilities: abilities(40) })
  s = withPerson(s, LATE_EMPEROR, {
    houseId: EMPIRE_HOUSE,
    alive: false,
    abilities: abilities(50),
  })
  const home = (from: number, to: number): HoldingId[] =>
    PROVINCES.slice(from, to).flatMap((p) => s.provinces[p]!.holdingIds)
  s = withPolity(s, EMPIRE, {
    rank: 2,
    ownerHouseId: EMPIRE_HOUSE,
    capitalProvinceId: PROVINCES[0]!,
    treasury: 900,
    homelandHoldingIds: home(0, 3),
  })
  s = withPolity(s, FALLEN, {
    rank: 3,
    ownerHouseId: FALLEN_HOUSE,
    capitalProvinceId: PROVINCES[8]!,
    territorialStatus: 'titular',
    homelandHoldingIds: home(6, 9),
  })
  for (const p of PROVINCES) s = bindProvinceToPolity(s, p, EMPIRE)
  s = withHouseLeader(s, EMPIRE_HOUSE, EMPEROR)
  s = withHouseLeader(s, FALLEN_HOUSE, PRETENDER)
  s = withPolityLeader(s, EMPIRE, EMPEROR)
  return withPolityLeader(s, FALLEN, PRETENDER)
}

function makeCtx(state: WorldState, config: Partial<SimulationConfig> = {}): TickContext {
  return {
    state,
    rng: createRng('test'),
    config: { ...defaultConfig, ...config },
    events: [],
    nextEventIndex: 0,
    deathsThisTick: [],
    deathRolesThisTick: {},
    nextPersonIndex: 10,
    nextHouseIndex: 10,
    nextPolityIndex: 10,
  }
}

const inCrisis = (s: WorldState, contender = false): WorldState => ({
  ...s,
  polities: {
    ...s.polities,
    [EMPIRE]: {
      ...s.polities[EMPIRE]!,
      realmCrisis: {
        startedWeek: s.absoluteWeek - 12,
        endsWeek: s.absoluteWeek + 200,
        severity: 60,
        ...(contender && { contenderPersonId: RIVAL }),
      },
    },
  },
})

const holdingOf = (s: WorldState, i: number) => s.provinces[PROVINCES[i]!]!.holdingIds[0]!
const ownerOf = (s: WorldState, i: number) => s.holdingTerminalPolityCache[holdingOf(s, i)]
const integrityMessages = (s: WorldState): string => {
  try {
    runIntegritySystem(makeCtx({ ...s, currentWeekOfYear: 48 }))
    return ''
  } catch (e) {
    return String(e)
  }
}
const succession = (contested: boolean) => ({
  houseId: EMPIRE_HOUSE,
  previousLeaderId: LATE_EMPEROR,
  successorId: EMPEROR,
  ...(contested && { contenderPersonId: RIVAL }),
})

describe('継承危機の始まり', () => {
  it('他国の土地を多く抱えた国を、見劣りする後継者が継ぐと始まる', () => {
    const result = startRealmCrisesAfterSuccession(makeCtx(makeWorld()), succession(true))
    const crisis = result.state.polities[EMPIRE]!.realmCrisis!
    // 40×6/9 + (50-20) + (30-20) + 15
    expect(crisis.severity).toBeCloseTo(26.67 + 30 + 10 + 15, 1)
    expect(crisis.contenderPersonId).toBe(RIVAL)
    expect(crisis.endsWeek - crisis.startedWeek).toBe(defaultConfig.realmCrisisDurationWeeks)
    expect(result.events.map((e) => e.type)).toEqual(['REALM_CRISIS_STARTED'])
  })

  it('前当主に劣らない後継者なら始まらない', () => {
    const s = makeWorld()
    s.persons[EMPEROR] = { ...s.persons[EMPEROR]!, abilities: abilities(50) }
    const result = startRealmCrisesAfterSuccession(makeCtx(s), succession(false))
    expect(result.state.polities[EMPIRE]!.realmCrisis).toBeUndefined()
  })

  it('他国の土地が少ない国は対象にしない', () => {
    const s = makeWorld()
    s.polities[EMPIRE] = {
      ...s.polities[EMPIRE]!,
      homelandHoldingIds: Object.keys(s.holdings) as HoldingId[],
    }
    expect(
      calcRealmCrisisSeverity(s, defaultConfig, {
        polityId: EMPIRE,
        previousLeaderId: LATE_EMPEROR,
        successorId: EMPEROR,
        contested: true,
      }),
    ).toBeUndefined()
  })
})

describe('旧国の復活', () => {
  const restore = () =>
    runRealmCrisisSystem(makeCtx(inCrisis(makeWorld()), { polityRestorationChance: 100 }))

  it('旧領を取り戻し、称号だけの状態から独立国に戻る', () => {
    const { state, events } = restore()
    expect([6, 7, 8].map((i) => ownerOf(state, i))).toEqual([FALLEN, FALLEN, FALLEN])
    expect(ownerOf(state, 5)).toBe(EMPIRE)
    const restored = state.polities[FALLEN]!
    expect(restored.territorialStatus).toBe('territorial')
    expect(restored.capitalProvinceId).toBe(PROVINCES[8])
    expect(events.map((e) => e.type)).toContain('POLITY_RESTORED')
    const claims = (state.claimIndex.byClaimant[EMPIRE] ?? []).map((id) => state.claims[id]!)
    expect(claims.map((c) => c.origin.kind)).toEqual(['secession', 'secession', 'secession'])
    expect(integrityMessages(state)).not.toMatch(new RegExp(`${FALLEN}|LandContract`))
  })

  it('保護期間のあいだ、元の国は土地を請求できない', () => {
    const { state } = restore()
    const holding = state.holdings[holdingOf(state, 6)]!
    expect(getClaimableHoldingOwner(state, EMPIRE, holding)).toBeUndefined()
    const later = {
      ...state,
      absoluteWeek: state.absoluteWeek + defaultConfig.independenceProtectionWeeks,
    }
    expect(getClaimableHoldingOwner(later, EMPIRE, holding)).toBe(FALLEN)
  })

  it('首都のある Province の旧領は取り戻せない', () => {
    const s = inCrisis(makeWorld())
    s.polities[EMPIRE] = { ...s.polities[EMPIRE]!, capitalProvinceId: PROVINCES[7]! }
    const { state } = runRealmCrisisSystem(makeCtx(s, { polityRestorationChance: 100 }))
    expect([6, 7, 8].map((i) => ownerOf(state, i))).toEqual([FALLEN, EMPIRE, FALLEN])
  })

  it('旧領が重なる国が同じ週に復活しても、先に独立した国の土地は奪わない', () => {
    let s = inCrisis(makeWorld())
    const otherHouse = createHouseId('h', 2)
    const otherLeader = createPersonId('pe', 4)
    const other = createPolityId('c', 2)
    s = withHouse(s, otherHouse, { memberIds: [otherLeader], seatProvinceId: PROVINCES[5]! })
    s = withPerson(s, otherLeader, { houseId: otherHouse, age: 40 })
    s = withPolity(s, other, {
      rank: 3,
      ownerHouseId: otherHouse,
      capitalProvinceId: PROVINCES[5]!,
      territorialStatus: 'titular',
      homelandHoldingIds: [holdingOf(s, 5), holdingOf(s, 6)],
    })
    s = withPolityLeader(withHouseLeader(s, otherHouse, otherLeader), other, otherLeader)
    const { state } = runRealmCrisisSystem(makeCtx(s, { polityRestorationChance: 100 }))
    expect([5, 6, 7, 8].map((i) => ownerOf(state, i))).toEqual([other, FALLEN, FALLEN, FALLEN])
  })

  it('反乱戦争中の土地は取り戻せない', () => {
    let s = inCrisis(makeWorld())
    const rebels = createPolityId('c', 3)
    s = withPolity(s, rebels, {
      rank: 5,
      kind: 'commonwealth',
      revoltState: { kind: 'revolting', revoltDefaultIds: [] },
    })
    const holdingId = holdingOf(s, 7)
    s = createChildLandContract(s, {
      provinceId: PROVINCES[7]!,
      parentContractId: s.landContractIndex.byHolding[holdingId]![0]!,
      granteePolityId: rebels,
      taxRateToGrantor: 0.3,
      holdingId,
    }).state
    const { state } = runRealmCrisisSystem(makeCtx(s, { polityRestorationChance: 100 }))
    const rootGrantees = [6, 7, 8].map(
      (i) =>
        state.landContracts[state.landContractIndex.byHolding[holdingOf(state, i)]![0]!]!
          .granteePolityId,
    )
    expect(rootGrantees).toEqual([FALLEN, EMPIRE, FALLEN])
  })

  it('当主が未成年の国は復活しない', () => {
    const s = inCrisis(makeWorld())
    s.persons[PRETENDER] = { ...s.persons[PRETENDER]!, age: 10 }
    const { state } = runRealmCrisisSystem(makeCtx(s, { polityRestorationChance: 100 }))
    expect(state.polities[FALLEN]!.territorialStatus).toBe('titular')
  })
})

describe('後継争いによる分裂', () => {
  const partition = (chance: number) =>
    runRealmCrisisSystem(
      makeCtx(inCrisis(makeWorld(), true), {
        realmPartitionChance: chance,
        polityRestorationChance: 0,
      }),
    )

  it('首都から遠い 1/3 を持って分家が独立する', () => {
    const { state, events, nextHouseIndex, nextPolityIndex } = partition(1)
    const newId = ownerOf(state, 8)!
    const created = state.polities[newId]!
    expect([6, 7, 8].map((i) => ownerOf(state, i))).toEqual([newId, newId, newId])
    expect(created.rank).toBe(3)
    expect(getPolityLeader(state, newId)).toBe(RIVAL)
    expect(state.persons[RIVAL]!.houseId).toBe(created.ownerHouseId)
    expect(created.ownerHouseId).not.toBe(EMPIRE_HOUSE)
    expect(getHouseLeader(state, EMPIRE_HOUSE)).toBe(EMPEROR)
    expect(created.treasury + state.polities[EMPIRE]!.treasury).toBeCloseTo(900)
    expect(state.polityIndex.byOwnerHouse[EMPIRE_HOUSE]).toEqual([EMPIRE])
    expect([nextHouseIndex, nextPolityIndex]).toEqual([11, 11])
    expect(events.map((e) => e.type)).toContain('REALM_PARTITIONED')
  })

  it('独立した君主は、元の国の任命権を失う', () => {
    let s = inCrisis(makeWorld(), true)
    for (const [slotIndex, id] of [RIVAL, EMPEROR].entries()) {
      const created = createPoliticalRight(s, {
        polityId: EMPIRE,
        target: { kind: 'polity_office_role', polityId: EMPIRE, role: 'advisor', slotIndex },
        holder: { kind: 'person', id },
        grantedWeek: 0,
      })
      if (!created.ok) throw new Error(created.error.message)
      s = created.value.state
    }
    const { state } = runRealmCrisisSystem(
      makeCtx(s, { realmPartitionChance: 1, polityRestorationChance: 0 }),
    )
    expect(Object.values(state.politicalRights).map((r) => r.holder.id)).toEqual([EMPEROR])
  })

  it('判定は危機ごとに 1 回だけ', () => {
    const { state } = partition(0)
    expect(state.polities[EMPIRE]!.realmCrisis).toBeDefined()
    expect(state.polities[EMPIRE]!.realmCrisis!.contenderPersonId).toBeUndefined()
  })
})

describe('危機の終わり', () => {
  it('期間が過ぎると収束する', () => {
    const s = inCrisis(makeWorld())
    const { state, events } = runRealmCrisisSystem(
      makeCtx({ ...s, absoluteWeek: s.absoluteWeek + 200 }),
    )
    expect(state.polities[EMPIRE]!.realmCrisis).toBeUndefined()
    expect(events.map((e) => e.type)).toEqual(['REALM_CRISIS_ENDED'])
  })
})
