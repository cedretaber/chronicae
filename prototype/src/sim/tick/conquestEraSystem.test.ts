import { describe, it, expect } from 'vitest'
import { runConquestEraSystem } from './conquestEraSystem'
import { runGoalMaintenanceSystem } from './goalMaintenanceSystem'
import type { TickContext } from './context'
import { defaultConfig } from '../config/defaultConfig'
import { createRng } from '../rng/rng'
import type { WorldState } from '../types/world'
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
import { hasSeizableNeighbor } from '../selectors/conquestEraSelectors'
import { calcPolityMilitaryPower } from '../selectors/militarySelectors'
import { computeAimCapacityForGoal } from '../selectors/goalSelectors'
import { calcRealmCrisisSeverity } from '../selectors/realmCrisisSelectors'
import { createOfficeAssignment, revokeOfficesByOrganization } from '../mutations/officeMutations'

const REALM = createPolityId('c', 0)
const RIVAL = createPolityId('c', 1)
const HOUSE = createHouseId('h', 0)
const RIVAL_HOUSE = createHouseId('h', 1)
const RULER = createPersonId('pe', 0)
const HEIR = createPersonId('pe', 1)
const RIVAL_RULER = createPersonId('pe', 2)
const P0 = createProvinceId('p', 0)
const P1 = createProvinceId('p', 1)

function makeWorld(ability = 60, ambition = 0.9): WorldState {
  let s: WorldState = { ...makeEmptyV016State(), absoluteWeek: 4800, currentYear: 100 }
  s = withProvince(s, P0, { neighbors: [P1] })
  s = withProvince(s, P1, { neighbors: [P0] })
  s = withHouse(s, HOUSE, { memberIds: [RULER, HEIR], seatProvinceId: P0 })
  s = withHouse(s, RIVAL_HOUSE, { memberIds: [RIVAL_RULER], seatProvinceId: P1 })
  s = withPerson(s, RULER, { houseId: HOUSE, age: 35 })
  s = withPerson(s, HEIR, { houseId: HOUSE, age: 25 })
  s = withPerson(s, RIVAL_RULER, { houseId: RIVAL_HOUSE, age: 35 })
  const ruler = s.persons[RULER]!
  s.persons[RULER] = {
    ...ruler,
    traits: { ...ruler.traits, ambition },
    abilities: Object.fromEntries(
      Object.keys(ruler.abilities).map((k) => [k, ability]),
    ) as typeof ruler.abilities,
  }
  s = withPolity(s, REALM, { rank: 3, ownerHouseId: HOUSE, capitalProvinceId: P0, adminPower: 50 })
  s = withPolity(s, RIVAL, { rank: 3, ownerHouseId: RIVAL_HOUSE, capitalProvinceId: P1 })
  s = bindProvinceToPolity(s, P0, REALM)
  s = bindProvinceToPolity(s, P1, RIVAL)
  s = withPolityLeader(withHouseLeader(s, HOUSE, RULER), REALM, RULER)
  return withPolityLeader(withHouseLeader(s, RIVAL_HOUSE, RIVAL_RULER), RIVAL, RIVAL_RULER)
}

function makeCtx(state: WorldState): TickContext {
  return {
    state,
    rng: createRng('test'),
    config: defaultConfig,
    events: [],
    nextEventIndex: 0,
    deathsThisTick: [],
    deathRolesThisTick: {},
    nextPersonIndex: 10,
    nextHouseIndex: 10,
    nextPolityIndex: 10,
  }
}

const start = () => runConquestEraSystem(makeCtx(makeWorld()))

describe('覇業の時代の始まり', () => {
  it('有能で野心のある当主の国で始まる', () => {
    const { state, events } = start()
    expect(state.polities[REALM]!.conquestEra).toEqual({
      rulerPersonId: RULER,
      startedWeek: 4800,
      startHoldingCount: 1,
    })
    expect(events.map((e) => e.type)).toEqual(['CONQUEST_ERA_STARTED'])
  })

  it.each([
    ['力量が足りない', makeWorld(30, 0.9)],
    ['野心が足りない', makeWorld(60, 0.3)],
    ['年次の判定の週ではない', { ...makeWorld(), absoluteWeek: 4804 }],
    [
      '攻める相手がいない',
      (() => {
        const s = makeWorld()
        return { ...s, provinces: { ...s.provinces, [P0]: { ...s.provinces[P0]!, neighbors: [] } } }
      })(),
    ],
    [
      '継承危機の最中',
      withPolity(makeWorld(), REALM, {
        ownerHouseId: HOUSE,
        realmCrisis: { startedWeek: 4700, endsWeek: 4940, severity: 60 },
      }),
    ],
  ])('%sときは始まらない', (_label, state) => {
    expect(runConquestEraSystem(makeCtx(state)).state.polities[REALM]!.conquestEra).toBeUndefined()
  })
})

describe('覇業の時代の効果', () => {
  it('国の力と手数が増える', () => {
    const before = makeWorld()
    const { state } = start()
    expect(calcPolityMilitaryPower(state, defaultConfig, REALM)).toBeCloseTo(
      calcPolityMilitaryPower(before, defaultConfig, REALM) *
        defaultConfig.conquestEraPowerMultiplier,
    )
    const owner = { kind: 'polity', id: REALM } as const
    expect(computeAimCapacityForGoal(before, defaultConfig, owner)).toBe(1)
    expect(computeAimCapacityForGoal(state, defaultConfig, owner)).toBe(3)
    expect(
      computeAimCapacityForGoal(state, { ...defaultConfig, aimParallelismCeiling: 1 }, owner),
    ).toBe(1)
  })

  it('方針を攻撃的拡張に改める', () => {
    const goals = Object.values(runGoalMaintenanceSystem(start()).state.goals)
    const own = goals.filter((g) => g.owner.id === REALM && g.status === 'active')
    expect(own.map((g) => g.kind)).toEqual(['aggressive_expansion'])
  })

  it('奪える土地が無い年は、方針を固定しない', () => {
    const { state } = start()
    const guarded: WorldState = {
      ...state,
      polities: {
        ...state.polities,
        [RIVAL]: {
          ...state.polities[RIVAL]!,
          independenceProtection: { fromPolityId: REALM, untilWeek: 9999 },
        },
      },
    }
    expect(hasSeizableNeighbor(state, defaultConfig, REALM)).toBe(true)
    expect(hasSeizableNeighbor(guarded, defaultConfig, REALM)).toBe(false)
  })

  it('覇業の主の死は、継承危機を深くする', () => {
    const { state } = start()
    const severity = (s: WorldState) =>
      calcRealmCrisisSeverity(
        s,
        { ...defaultConfig, realmCrisisMinForeignHoldings: 0 },
        { polityId: REALM, previousLeaderId: RULER, successorId: HEIR, contested: false },
      )!
    expect(severity(state) - severity(makeWorld())).toBeCloseTo(
      defaultConfig.realmCrisisConquerorSeverity,
    )
  })
})

describe('覇業の時代の終わり', () => {
  it('当主が替わると終わり、領地の増減を知らせる', () => {
    const started = start()
    const org = { kind: 'polity', id: REALM } as const
    const replaced = createOfficeAssignment(
      revokeOfficesByOrganization(started.state, org, 'leader'),
      org,
      'leader',
      HEIR,
    )
    const { state, events } = runConquestEraSystem(makeCtx({ ...replaced, absoluteWeek: 4804 }))
    expect(state.polities[REALM]!.conquestEra).toBeUndefined()
    expect(events.map((e) => e.type)).toEqual(['CONQUEST_ERA_ENDED'])
    expect(events[0]!.messageParams).toMatchObject({ from: 1, to: 1 })
  })

  it('能力が衰えても、在位中は続く', () => {
    const { state } = start()
    const ruler = state.persons[RULER]!
    const faded = makeWorld(10).persons[RULER]!.abilities
    const later = {
      ...state,
      absoluteWeek: 4848,
      persons: { ...state.persons, [RULER]: { ...ruler, abilities: faded } },
    }
    expect(runConquestEraSystem(makeCtx(later)).state.polities[REALM]!.conquestEra).toBeDefined()
  })
})
