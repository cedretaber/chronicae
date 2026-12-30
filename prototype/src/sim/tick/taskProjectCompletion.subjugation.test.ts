// v0.67 征服戦争 Task 6: subjugate_polity aim → wage_subjugation project の配管テスト。
// - aimKindToProjectKind('subjugate_polity') === 'wage_subjugation'
// - handlePrepareProjectCompletionMut 経由で target polity が active なら project が作られる
// - target polity が消滅/inactive なら project は作られない (aim は待機に戻る)

import { describe, expect, it } from 'vitest'
import {
  createPersonId,
  createHouseId,
  createProvinceId,
  createPolityId,
  createAimId,
} from '../types/ids'
import type { WorldState } from '../types/world'
import type { SubjugationProject } from '../types/project'
import { defaultConfig } from '../config/defaultConfig'
import { handlePrepareProjectCompletionMut } from './taskProjectCompletion'
import { aimKindToProjectKind } from '../mutations/projectMutations'
import { getInitialProjectStageKey } from '../config/projectStageSequences'
import {
  makeEmptyV016State,
  withPerson,
  withHouse,
  withProvince,
  withPolity,
  withAim,
} from '../testFixtures'

const attackerHouseId = createHouseId('h-sj-atk', 0)
const attackerId = createPolityId('c-sj', 0)
const targetId = createPolityId('c-sj', 1)
const provinceId = createProvinceId('p', 0)
const creatorPersonId = createPersonId('pe', 0)
const aimId = createAimId(0)

function makeBaseState(): WorldState {
  let state = makeEmptyV016State()
  state = withProvince(state, provinceId, {})
  state = withHouse(state, attackerHouseId, { seatProvinceId: provinceId })
  state = withPerson(state, creatorPersonId, { houseId: attackerHouseId })
  state = withPolity(state, attackerId, {
    ownerHouseId: attackerHouseId,
    capitalProvinceId: provinceId,
  })
  return state
}

function withSubjugatePolityAim(state: WorldState): WorldState {
  return withAim(state, aimId, { kind: 'polity', id: attackerId }, 'subjugate_polity', {
    target: { kind: 'polity', id: targetId },
    targetProgress: 1,
  })
}

describe('subjugate_polity 生成経路 (v0.67 Task 6)', () => {
  it('aimKindToProjectKind が subjugate_polity → wage_subjugation を返す', () => {
    expect(aimKindToProjectKind('subjugate_polity')).toBe('wage_subjugation')
  })

  it('target polity が active なら wage_subjugation project が生成される', () => {
    let state = makeBaseState()
    state = withPolity(state, targetId, { capitalProvinceId: provinceId })
    state = withSubjugatePolityAim(state)
    const aim = state.aims[aimId]!

    const events: unknown[] = []
    handlePrepareProjectCompletionMut(
      state,
      defaultConfig,
      aim,
      creatorPersonId,
      state.absoluteWeek,
      (e) => events.push(e),
      'success',
    )

    const projects = Object.values(state.projects)
    expect(projects).toHaveLength(1)
    const project = projects[0] as SubjugationProject
    expect(project.kind).toBe('wage_subjugation')
    expect(project.owner).toEqual({ kind: 'polity', id: attackerId })
    expect(project.counterpartyPolityId).toBe(targetId)
    expect(project.preparation).toBe(0)
    expect(project.leverage).toBe(0)
    expect(project.commitment).toBe(0)
    expect(project.currentStageKey).toBe(getInitialProjectStageKey('wage_subjugation'))

    expect(state.aims[aimId]?.activeTaskId).toBeUndefined()
  })

  it('target polity が消滅していれば project は作られない', () => {
    let state = makeBaseState()
    // targetId の Polity を作らない (消滅済み相当)
    state = withSubjugatePolityAim(state)
    const aim = state.aims[aimId]!

    handlePrepareProjectCompletionMut(
      state,
      defaultConfig,
      aim,
      creatorPersonId,
      state.absoluteWeek,
      () => {},
      'success',
    )

    expect(Object.keys(state.projects)).toHaveLength(0)
    expect(state.aims[aimId]?.activeTaskId).toBeUndefined()
  })

  it('target polity が inactive なら project は作られない', () => {
    let state = makeBaseState()
    state = withPolity(state, targetId, { capitalProvinceId: provinceId, active: false })
    state = withSubjugatePolityAim(state)
    const aim = state.aims[aimId]!

    handlePrepareProjectCompletionMut(
      state,
      defaultConfig,
      aim,
      creatorPersonId,
      state.absoluteWeek,
      () => {},
      'success',
    )

    expect(Object.keys(state.projects)).toHaveLength(0)
  })
})
