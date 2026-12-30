import { describe, it, expect } from 'vitest'
import { makeEmptyV016State, withProvince, withPolity, withHouse } from '../testFixtures'
import { describeWarGoal } from '../mutations/warMutations'
import { isWarGoalApplicable } from './warCreationSystem'
import { isWarGoalRefStale } from './peaceSettlementSystem'
import type { PolityId, HouseId, ProvinceId } from '../types/ids'
import type { SubjugatePolityWarGoal } from '../types/war'

// v0.67 征服戦争 (subjugation-war-design.md §1): subjugate_polity WarGoal の型・
//   isWarGoalApplicable / isWarGoalRefStale / describeWarGoal の単体テスト (Task 2)。
//   決着処理 (applyPolityCapture 適用・部分割譲) 自体は Task 3 の範囲。

const attackerId = 'c-subj-atk' as PolityId
const targetId = 'c-subj-tgt' as PolityId
const attackerHouseId = 'h-subj-atk' as HouseId
const targetHouseId = 'h-subj-tgt' as HouseId
const provinceId = 'pr-subj-0' as ProvinceId

function baseGoal(): SubjugatePolityWarGoal {
  return {
    kind: 'subjugate_polity',
    targetPolityId: targetId,
    attackerPolityId: attackerId,
    requiredWarScore: 60,
  }
}

// 攻撃側・標的側とも active かつ ownerHouseId を持つ、統治家の異なる正常な世界。
function setupWorld() {
  let s = makeEmptyV016State()
  s = withProvince(s, provinceId)
  s = withHouse(s, attackerHouseId)
  s = withHouse(s, targetHouseId)
  s = withPolity(s, attackerId, {
    ownerHouseId: attackerHouseId,
    capitalProvinceId: provinceId,
  })
  s = withPolity(s, targetId, {
    ownerHouseId: targetHouseId,
    capitalProvinceId: provinceId,
  })
  return s
}

describe('describeWarGoal (subjugate_polity)', () => {
  it('holding 参照なしで subjugate_polity を記述する', () => {
    const s = setupWorld()
    const desc = describeWarGoal(s, baseGoal())
    expect(desc).toEqual({
      kind: 'subjugate_polity',
      targetPolityId: targetId,
      attackerPolityId: attackerId,
    })
  })
})

describe('isWarGoalApplicable (subjugate_polity)', () => {
  it('正常系: 異なる統治家・双方 active なら true', () => {
    const s = setupWorld()
    expect(isWarGoalApplicable(s, baseGoal())).toBe(true)
  })

  it('commonwealth (ownerHouseId 不在) の attacker は false', () => {
    let s = setupWorld()
    const { ownerHouseId: _omit, ...rest } = s.polities[attackerId]!
    void _omit
    s = withPolity(s, attackerId, rest)
    expect(isWarGoalApplicable(s, baseGoal())).toBe(false)
  })

  it('commonwealth (ownerHouseId 不在) の target は false', () => {
    let s = setupWorld()
    const { ownerHouseId: _omit, ...rest } = s.polities[targetId]!
    void _omit
    s = withPolity(s, targetId, rest)
    expect(isWarGoalApplicable(s, baseGoal())).toBe(false)
  })

  it('同一統治家 (politiesShareOwnerHouse) なら false', () => {
    let s = setupWorld()
    s = withPolity(s, targetId, {
      ...s.polities[targetId]!,
      ownerHouseId: attackerHouseId,
    })
    expect(isWarGoalApplicable(s, baseGoal())).toBe(false)
  })

  it('attacker が inactive なら false', () => {
    let s = setupWorld()
    s = withPolity(s, attackerId, { ...s.polities[attackerId]!, active: false })
    expect(isWarGoalApplicable(s, baseGoal())).toBe(false)
  })

  it('target が inactive なら false', () => {
    let s = setupWorld()
    s = withPolity(s, targetId, { ...s.polities[targetId]!, active: false })
    expect(isWarGoalApplicable(s, baseGoal())).toBe(false)
  })

  it('attackerPolityId === targetPolityId なら false', () => {
    const s = setupWorld()
    expect(isWarGoalApplicable(s, { ...baseGoal(), targetPolityId: attackerId })).toBe(false)
  })

  it('requiredWarScore <= 0 なら false', () => {
    const s = setupWorld()
    expect(isWarGoalApplicable(s, { ...baseGoal(), requiredWarScore: 0 })).toBe(false)
  })
})

describe('isWarGoalRefStale (subjugate_polity)', () => {
  it('正常系: target/attacker とも territorial なら false', () => {
    const s = setupWorld()
    expect(isWarGoalRefStale(s, baseGoal())).toBe(false)
  })

  it('target Polity が消滅していたら true', () => {
    const s = setupWorld()
    expect(isWarGoalRefStale(s, { ...baseGoal(), targetPolityId: 'c-ghost' as PolityId })).toBe(
      true,
    )
  })

  it('attacker Polity が消滅していたら true', () => {
    const s = setupWorld()
    expect(isWarGoalRefStale(s, { ...baseGoal(), attackerPolityId: 'c-ghost' as PolityId })).toBe(
      true,
    )
  })

  it('target が titular 化していたら true', () => {
    let s = setupWorld()
    s = withPolity(s, targetId, { ...s.polities[targetId]!, territorialStatus: 'titular' })
    expect(isWarGoalRefStale(s, baseGoal())).toBe(true)
  })

  it('target の ownerHouseId が失われていたら true', () => {
    let s = setupWorld()
    const { ownerHouseId: _omit, ...rest } = s.polities[targetId]!
    void _omit
    s = withPolity(s, targetId, rest)
    expect(isWarGoalRefStale(s, baseGoal())).toBe(true)
  })
})
