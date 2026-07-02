import { describe, expect, it } from 'vitest'
import type { WorldState } from '../types/world'
import type { HouseId, PersonId, PolityId } from '../types/ids'
import { defaultConfig } from '../config/defaultConfig'
import {
  makeEmptyV016State,
  withHouse,
  withHouseLeader,
  withPerson,
  withPolity,
  withPolityLeader,
} from '../testFixtures'
import { recordHostileActMut } from './hostilityMutations'

const HOUSE_AGG = 'h-agg' as HouseId
const HOUSE_VIC = 'h-vic' as HouseId
const AGG_LEADER = 'pe-agg-l' as PersonId
const VIC_LEADER = 'pe-vic-l' as PersonId
const VIC_CHILD = 'pe-vic-c' as PersonId
const VIC_DEAD = 'pe-vic-d' as PersonId
const POLITY_AGG = 'c-agg' as PolityId
const POLITY_VIC = 'c-vic' as PolityId

function buildState(
  vicLeaderAttitudes: Record<string, { affection: number; respect: number }> = {},
): WorldState {
  let s = makeEmptyV016State()
  s = withHouse(s, HOUSE_AGG)
  s = withHouse(s, HOUSE_VIC)
  s = withPerson(s, AGG_LEADER, { houseId: HOUSE_AGG })
  s = withPerson(s, VIC_LEADER, { houseId: HOUSE_VIC, attitudes: vicLeaderAttitudes })
  s = withPerson(s, VIC_CHILD, { houseId: HOUSE_VIC, age: 8, lifeStage: 'childhood' })
  s = withPerson(s, VIC_DEAD, { houseId: HOUSE_VIC, alive: false })
  s = withHouseLeader(s, HOUSE_AGG, AGG_LEADER)
  s = withHouseLeader(s, HOUSE_VIC, VIC_LEADER)
  s = withPolity(s, POLITY_AGG, { ownerHouseId: HOUSE_AGG })
  s = withPolity(s, POLITY_VIC, { ownerHouseId: HOUSE_VIC })
  return s
}

function draftOf(s: WorldState): WorldState {
  return { ...s, persons: { ...s.persons } }
}

const KEY_TO_AGG = `house:${HOUSE_AGG}`
const KEY_TO_VIC = `house:${HOUSE_VIC}`

describe('recordHostileActMut', () => {
  it('writes victim deltas to all living victim-house members (children included, dead excluded)', () => {
    const ws = draftOf(buildState())
    recordHostileActMut(ws, defaultConfig, {
      kind: 'seizure_started',
      aggressorPolityId: POLITY_AGG,
      victimPolityId: POLITY_VIC,
    })
    expect(ws.persons[VIC_LEADER]?.attitudes[KEY_TO_AGG]).toEqual({ affection: -10, respect: 0 })
    expect(ws.persons[VIC_CHILD]?.attitudes[KEY_TO_AGG]).toEqual({ affection: -10, respect: 0 })
    expect(ws.persons[VIC_DEAD]?.attitudes[KEY_TO_AGG]).toBeUndefined()
    // 一方向: aggressorRespect 0 の act は加害側に書かない
    expect(ws.persons[AGG_LEADER]?.attitudes[KEY_TO_VIC]).toBeUndefined()
  })

  it('writes aggressor respect when the delta table has a non-zero aggressorRespect', () => {
    const ws = draftOf(buildState())
    recordHostileActMut(ws, defaultConfig, {
      kind: 'war_repelled',
      aggressorPolityId: POLITY_AGG,
      victimPolityId: POLITY_VIC,
    })
    // 被害側 (守り切った側) → 加害側: affection -10, respect -15 (侮り)
    expect(ws.persons[VIC_LEADER]?.attitudes[KEY_TO_AGG]).toEqual({ affection: -10, respect: -15 })
    // 加害側 → 被害側: respect +15 (見直す)
    expect(ws.persons[AGG_LEADER]?.attitudes[KEY_TO_VIC]).toEqual({ affection: 0, respect: 15 })
  })

  it('returns a hostile transition when the victim leader crosses the hostile threshold', () => {
    const ws = draftOf(buildState({ [KEY_TO_AGG]: { affection: -20, respect: 0 } }))
    const transitions = recordHostileActMut(ws, defaultConfig, {
      kind: 'seizure_started', // -10 -> affection -30 <= -25
      aggressorPolityId: POLITY_AGG,
      victimPolityId: POLITY_VIC,
    })
    expect(transitions).toEqual([
      { fromHouseId: HOUSE_VIC, toHouseId: HOUSE_AGG, newLabel: 'hostile' },
    ])
  })

  it('returns a feud transition when crossing the feud threshold', () => {
    const ws = draftOf(buildState({ [KEY_TO_AGG]: { affection: -50, respect: 0 } }))
    const transitions = recordHostileActMut(ws, defaultConfig, {
      kind: 'war_territory_lost', // -30 -> affection -80 <= -60
      aggressorPolityId: POLITY_AGG,
      victimPolityId: POLITY_VIC,
    })
    expect(transitions).toEqual([
      { fromHouseId: HOUSE_VIC, toHouseId: HOUSE_AGG, newLabel: 'feud' },
    ])
  })

  it('returns no transition when no threshold is crossed', () => {
    const ws = draftOf(buildState())
    const transitions = recordHostileActMut(ws, defaultConfig, {
      kind: 'seizure_started', // 0 -> -10, still neutral
      aggressorPolityId: POLITY_AGG,
      victimPolityId: POLITY_VIC,
    })
    expect(transitions).toEqual([])
  })

  it('falls back to writing only the victim polity leader when the victim has no ruling house', () => {
    let s = buildState()
    const vic = s.polities[POLITY_VIC]!
    const { ownerHouseId: _drop, ...rest } = vic
    void _drop
    s = { ...s, polities: { ...s.polities, [POLITY_VIC]: rest }, polityIndex: { byOwnerHouse: {} } }
    // republic 相当: getPolityLeader が VIC_LEADER を返すよう polity:leader Office を貼る
    s = withPolityLeader(s, POLITY_VIC, VIC_LEADER)
    const ws = draftOf(s)
    const transitions = recordHostileActMut(ws, defaultConfig, {
      kind: 'seizure_started',
      aggressorPolityId: POLITY_AGG,
      victimPolityId: POLITY_VIC,
    })
    expect(ws.persons[VIC_LEADER]?.attitudes[KEY_TO_AGG]?.affection).toBe(-10)
    // 統治家の無い側が絡む act は transition を返さない (design §1)
    expect(transitions).toEqual([])
    // 同家の他の成員 (child) には書かない: fallback は指導者個人のみ
    expect(ws.persons[VIC_CHILD]?.attitudes[KEY_TO_AGG]).toBeUndefined()
  })

  it('falls back to the aggressor polity: key when the aggressor has no ruling house', () => {
    let s = buildState()
    const agg = s.polities[POLITY_AGG]!
    const { ownerHouseId: _drop, ...rest } = agg
    void _drop
    s = { ...s, polities: { ...s.polities, [POLITY_AGG]: rest }, polityIndex: { byOwnerHouse: {} } }
    // republic 相当: getPolityLeader が AGG_LEADER を返すよう polity:leader Office を貼る
    s = withPolityLeader(s, POLITY_AGG, AGG_LEADER)
    const ws = draftOf(s)
    const transitions = recordHostileActMut(ws, defaultConfig, {
      kind: 'seizure_started',
      aggressorPolityId: POLITY_AGG,
      victimPolityId: POLITY_VIC,
    })
    // 書き込み先は加害 Polity の polity: キー (getAttitudeTowardPolity の読み取り fallback と一致)
    const KEY_TO_AGG_POLITY = `polity:${POLITY_AGG}`
    expect(ws.persons[VIC_LEADER]?.attitudes[KEY_TO_AGG_POLITY]).toEqual({
      affection: -10,
      respect: 0,
    })
    expect(ws.persons[VIC_LEADER]?.attitudes[KEY_TO_AGG]).toBeUndefined()
    // 加害側に ownerHouse が無い act は transition を返さない (design §1)
    expect(transitions).toEqual([])
  })

  it('is a no-op when either polity does not exist', () => {
    const ws = draftOf(buildState())
    const transitions = recordHostileActMut(ws, defaultConfig, {
      kind: 'seizure_started',
      aggressorPolityId: 'c-missing' as PolityId,
      victimPolityId: POLITY_VIC,
    })
    expect(transitions).toEqual([])
    expect(ws.persons[VIC_LEADER]?.attitudes[KEY_TO_AGG]).toBeUndefined()
  })
})
