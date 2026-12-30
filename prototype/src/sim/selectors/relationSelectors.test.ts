import { describe, expect, it } from 'vitest'
import type { HouseId, PersonId, PolityId } from '../types/ids'
import { defaultConfig } from '../config/defaultConfig'
import {
  makeEmptyV016State,
  withHouse,
  withHouseLeader,
  withPerson,
  withPolity,
} from '../testFixtures'
import {
  relationLabelForAffection,
  getAttitudeTowardPolity,
  getPolityRelationLabel,
  getHouseRelationLabel,
} from './relationSelectors'

const HOUSE_A = 'h-a' as HouseId
const HOUSE_B = 'h-b' as HouseId
const LEADER_A = 'pe-a' as PersonId
const POLITY_A = 'c-a' as PolityId
const POLITY_B = 'c-b' as PolityId

// Polity A (統治家 A・当主 LEADER_A) と Polity B (統治家 B) の 2 国を建てる。
// 当主は house:leader Office で officeIndex に登録する (getHouseLeader が読む)。
function buildState(leaderAttitudes: Record<string, { affection: number; respect: number }>) {
  let s = makeEmptyV016State()
  s = withHouse(s, HOUSE_A)
  s = withHouse(s, HOUSE_B)
  s = withPerson(s, LEADER_A, { houseId: HOUSE_A, attitudes: leaderAttitudes })
  s = withHouseLeader(s, HOUSE_A, LEADER_A)
  s = withPolity(s, POLITY_A, { ownerHouseId: HOUSE_A })
  s = withPolity(s, POLITY_B, { ownerHouseId: HOUSE_B })
  return s
}

describe('relationLabelForAffection', () => {
  it.each([
    [-60, 'feud'],
    [-59.9, 'hostile'],
    [-25, 'hostile'],
    [-24.9, 'neutral'],
    [24.9, 'neutral'],
    [25, 'friendly'],
  ] as const)('affection %f -> %s', (affection, expected) => {
    expect(relationLabelForAffection(defaultConfig, affection)).toBe(expected)
  })
})

describe('getAttitudeTowardPolity', () => {
  it('reads the house: key toward the target ruling house', () => {
    const s = buildState({ [`house:${HOUSE_B}`]: { affection: -40, respect: 10 } })
    const leader = s.persons[LEADER_A]!
    expect(getAttitudeTowardPolity(s, leader, POLITY_B)).toEqual({ affection: -40, respect: 10 })
  })

  it('falls back to the polity: key when the target has no ruling house', () => {
    let s = buildState({ [`polity:${POLITY_B}`]: { affection: -30, respect: 0 } })
    const polityB = s.polities[POLITY_B]!
    const entries = Object.entries(polityB).filter(([key]) => key !== 'ownerHouseId')
    const polityWithoutOwner = Object.fromEntries(entries) as typeof polityB
    s = { ...s, polities: { ...s.polities, [POLITY_B]: polityWithoutOwner } }
    const leader = s.persons[LEADER_A]!
    expect(getAttitudeTowardPolity(s, leader, POLITY_B).affection).toBe(-30)
  })

  it('returns zero attitude when no key exists', () => {
    const s = buildState({})
    const leader = s.persons[LEADER_A]!
    expect(getAttitudeTowardPolity(s, leader, POLITY_B)).toEqual({ affection: 0, respect: 0 })
  })
})

describe('getPolityRelationLabel', () => {
  it('derives the label from the from-polity leader attitude', () => {
    const s = buildState({ [`house:${HOUSE_B}`]: { affection: -70, respect: 0 } })
    expect(getPolityRelationLabel(s, defaultConfig, POLITY_A, POLITY_B)).toBe('feud')
  })

  it('returns neutral when the from polity has no leader', () => {
    const s = buildState({})
    expect(getPolityRelationLabel(s, defaultConfig, POLITY_B, POLITY_A)).toBe('neutral')
  })
})

describe('getHouseRelationLabel', () => {
  it('derives the label from the house leader attitude toward the other house', () => {
    const s = buildState({ [`house:${HOUSE_B}`]: { affection: -30, respect: 0 } })
    expect(getHouseRelationLabel(s, defaultConfig, HOUSE_A, HOUSE_B)).toBe('hostile')
  })

  it('returns neutral when the house has no leader', () => {
    const s = buildState({})
    expect(getHouseRelationLabel(s, defaultConfig, HOUSE_B, HOUSE_A)).toBe('neutral')
  })
})
