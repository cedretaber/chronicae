import { describe, it, expect } from 'vitest'
import type { WorldState } from '../types/world'
import type { ExecuteSeizureProject, CounterSeizureProject } from '../types/project'
import type {
  AimId,
  HoldingId,
  HouseId,
  PersonId,
  PolityId,
  ProjectId,
  ProvinceId,
  SeizureProcessId,
} from '../types/ids'
import { defaultConfig } from '../config/defaultConfig'
import {
  makeEmptyV016State,
  withProvince,
  withPolity,
  withHouse,
  withPerson,
  bindProvinceToHouseViaPolity,
} from '../testFixtures'
import {
  handlePreparatoryStageCompletionMut,
  applySeizureTaskCompletionBonusMut,
} from './taskProjectCompletion'

// v0.65 Task 8: execute_seizure Project が prepare_argument (preparatory) を終えて
// execute_project (final) に入る瞬間に SeizureProcess を生成する挙動、および
// advance_seizure task 完了ボーナスの加算を検証する。

const AGGRESSOR_ID = 'c-aggressor' as PolityId
const DEFENDER_ID = 'c-defender' as PolityId
const PROJECT_ID = 'proj-seizure-1' as ProjectId
const AIM_ID = 'ai-test' as AimId
const PERSON_ID = 'pe-0' as PersonId
const HOUSE_ID = 'h-0' as HouseId
const DEFENDER_HOUSE_ID = 'h-def' as HouseId

function buildBase(): { state: WorldState; holdingId: HoldingId } {
  let s = makeEmptyV016State()
  const provinceId = 'pr-1' as ProvinceId
  s = withProvince(s, provinceId)
  // 期限内に奪いきれるだけの戦力差を付ける (v0.69: 見込みがない押領は始めない)
  s = withPolity(s, AGGRESSOR_ID, { rank: 2, capitalProvinceId: provinceId, adminPower: 100 })
  s = withPolity(s, DEFENDER_ID, { rank: 2, capitalProvinceId: provinceId, adminPower: 10 })
  s = withHouse(s, HOUSE_ID, { active: true })
  s = withPerson(s, PERSON_ID, { houseId: HOUSE_ID })
  s = withHouse(s, DEFENDER_HOUSE_ID)
  s = bindProvinceToHouseViaPolity(s, provinceId, DEFENDER_ID, DEFENDER_HOUSE_ID)
  const holdingId = s.provinces[provinceId]?.holdingIds[0] as HoldingId
  return { state: s, holdingId }
}

function withExecuteSeizureProject(
  state: WorldState,
  holdingId: HoldingId,
  overrides: Partial<ExecuteSeizureProject> = {},
): WorldState {
  const project: ExecuteSeizureProject = {
    id: PROJECT_ID,
    owner: { kind: 'polity', id: AGGRESSOR_ID },
    origin: { kind: 'aim', aimId: AIM_ID },
    kind: 'execute_seizure',
    creatorPersonId: PERSON_ID,
    supervisorPersonId: PERSON_ID,
    status: 'active',
    progress: 0,
    targetProgress: 100,
    currentStageKey: 'prepare_argument',
    createdWeek: 0,
    reasonIds: [],
    holdingId,
    defenderPolityId: DEFENDER_ID,
    ...overrides,
  }
  return { ...state, projects: { ...state.projects, [PROJECT_ID]: project } }
}

describe('handlePreparatoryStageCompletionMut (execute_seizure -> SeizureProcess creation)', () => {
  it('does not start a seizure when the defender lost the land during preparation (v0.68)', () => {
    const { state, holdingId } = buildBase()
    const ws: WorldState = {
      ...withExecuteSeizureProject(state, holdingId),
      holdingTerminalPolityCache: { [holdingId]: 'c-third' as PolityId },
    }
    handlePreparatoryStageCompletionMut(ws, defaultConfig, PROJECT_ID, 'success', () => {})
    expect(Object.keys(ws.seizureProcesses)).toHaveLength(0)
  })

  it('creates a SeizureProcess and writes seizureProcessId back onto the project when prepare_argument succeeds', () => {
    const { state, holdingId } = buildBase()
    const withProject = withExecuteSeizureProject(state, holdingId)
    const ws: WorldState = {
      ...withProject,
      seizureProcesses: { ...withProject.seizureProcesses },
      seizureProcessIndex: {
        byHolding: { ...withProject.seizureProcessIndex.byHolding },
        byAggressor: { ...withProject.seizureProcessIndex.byAggressor },
        byDefender: { ...withProject.seizureProcessIndex.byDefender },
      },
      projects: { ...withProject.projects },
    }

    handlePreparatoryStageCompletionMut(ws, defaultConfig, PROJECT_ID, 'success', () => {})

    const updatedProject = ws.projects[PROJECT_ID] as ExecuteSeizureProject | undefined
    expect(updatedProject?.currentStageKey).toBe('execute_project')
    expect(updatedProject?.seizureProcessId).toBeDefined()

    const seizureProcessId = updatedProject?.seizureProcessId as SeizureProcessId
    const process = ws.seizureProcesses[seizureProcessId]
    expect(process).toBeDefined()
    expect(process?.holdingId).toBe(holdingId)
    expect(process?.aggressorPolityId).toBe(AGGRESSOR_ID)
    expect(process?.defenderPolityId).toBe(DEFENDER_ID)
    expect(process?.aggressorProjectId).toBe(PROJECT_ID)
    expect(process?.aimId).toBe(AIM_ID)
    expect(process?.status).toBe('active')
    expect(process?.aggressorProgress).toBe(0)
    expect(process?.defenderProgress).toBe(0)

    expect(ws.seizureProcessIndex.byHolding[holdingId as string]).toBe(seizureProcessId)
  })

  it('does not create a duplicate SeizureProcess when the holding already has an active one', () => {
    const { state, holdingId } = buildBase()
    const withProject = withExecuteSeizureProject(state, holdingId)
    const existingId = 'sz-existing' as SeizureProcessId
    const ws: WorldState = {
      ...withProject,
      seizureProcesses: {
        ...withProject.seizureProcesses,
        [existingId]: {
          id: existingId,
          holdingId,
          aggressorPolityId: 'c-other' as PolityId,
          defenderPolityId: DEFENDER_ID,
          status: 'active',
          aggressorProgress: 0,
          defenderProgress: 0,
          aggressorProgressRate: 1,
          defenderProgressRate: 1,
          startedWeek: 0,
          deadlineWeek: 1000,
          aggressorProjectId: 'proj-other' as ProjectId,
          aimId: AIM_ID,
        },
      },
      seizureProcessIndex: {
        byHolding: {
          ...withProject.seizureProcessIndex.byHolding,
          [holdingId as string]: existingId,
        },
        byAggressor: { ...withProject.seizureProcessIndex.byAggressor },
        byDefender: { ...withProject.seizureProcessIndex.byDefender },
      },
      projects: { ...withProject.projects },
    }

    handlePreparatoryStageCompletionMut(ws, defaultConfig, PROJECT_ID, 'success', () => {})

    const updatedProject = ws.projects[PROJECT_ID] as ExecuteSeizureProject | undefined
    // v0.69: 押領の実体を持てない Project は走らせ続けず、その場で失敗させる
    expect(updatedProject).toMatchObject({
      status: 'failed',
      terminalReason: 'target_unavailable',
    })
    expect(updatedProject?.seizureProcessId).toBeUndefined()
    expect(Object.keys(ws.seizureProcesses)).toHaveLength(1)
  })
})

describe('applySeizureTaskCompletionBonusMut', () => {
  it('adds config.seizureTaskCompletionBonus to aggressorProgress for a default-ability assignee (abilityFactor = 1.0)', () => {
    const { state, holdingId } = buildBase()
    const seizureProcessId = 'sz-0' as SeizureProcessId
    const withProject = withExecuteSeizureProject(state, holdingId, { seizureProcessId })
    const ws: WorldState = {
      ...withProject,
      seizureProcesses: {
        [seizureProcessId]: {
          id: seizureProcessId,
          holdingId,
          aggressorPolityId: AGGRESSOR_ID,
          defenderPolityId: DEFENDER_ID,
          status: 'active',
          aggressorProgress: 10,
          defenderProgress: 10,
          aggressorProgressRate: 5,
          defenderProgressRate: 5,
          startedWeek: 0,
          deadlineWeek: 1000,
          aggressorProjectId: PROJECT_ID,
          aimId: AIM_ID,
        },
      },
    }

    const project = ws.projects[PROJECT_ID] as ExecuteSeizureProject
    applySeizureTaskCompletionBonusMut(ws, defaultConfig, project, PERSON_ID)

    const updated = ws.seizureProcesses[seizureProcessId]
    expect(updated?.aggressorProgress).toBeCloseTo(10 + defaultConfig.seizureTaskCompletionBonus)
    expect(updated?.defenderProgress).toBe(10)
  })

  it('is a no-op for non-execute_seizure project kinds', () => {
    const { state, holdingId } = buildBase()
    const seizureProcessId = 'sz-0' as SeizureProcessId
    const counterProject: CounterSeizureProject = {
      id: 'proj-counter-1' as ProjectId,
      owner: { kind: 'polity', id: DEFENDER_ID },
      origin: { kind: 'system', reasonKey: 'test' },
      kind: 'counter_seizure',
      creatorPersonId: PERSON_ID,
      supervisorPersonId: PERSON_ID,
      status: 'active',
      progress: 0,
      targetProgress: 100,
      currentStageKey: 'execute_project',
      createdWeek: 0,
      reasonIds: [],
      holdingId,
      aggressorPolityId: AGGRESSOR_ID,
      seizureProcessId,
    }
    const ws: WorldState = {
      ...state,
      seizureProcesses: {
        [seizureProcessId]: {
          id: seizureProcessId,
          holdingId,
          aggressorPolityId: AGGRESSOR_ID,
          defenderPolityId: DEFENDER_ID,
          status: 'active',
          aggressorProgress: 10,
          defenderProgress: 10,
          aggressorProgressRate: 5,
          defenderProgressRate: 5,
          startedWeek: 0,
          deadlineWeek: 1000,
          aggressorProjectId: PROJECT_ID,
          aimId: AIM_ID,
        },
      },
    }

    applySeizureTaskCompletionBonusMut(ws, defaultConfig, counterProject, PERSON_ID)

    expect(ws.seizureProcesses[seizureProcessId]?.aggressorProgress).toBe(10)
  })

  it('is a no-op when the project has no seizureProcessId yet', () => {
    const { state, holdingId } = buildBase()
    const withProject = withExecuteSeizureProject(state, holdingId)
    const project = withProject.projects[PROJECT_ID] as ExecuteSeizureProject

    // Should not throw despite no seizureProcesses entries existing.
    expect(() =>
      applySeizureTaskCompletionBonusMut(withProject, defaultConfig, project, PERSON_ID),
    ).not.toThrow()
  })
})
