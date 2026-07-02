// v0.67 征服戦争 Task 6: resolveOpenDiplomaticPlay の wage_subjugation 特別扱いテスト。
// - open_diplomatic_play ステージで play が生成され project.diplomaticPlayId がセットされる
// - acquire_land 等と異なり Pressure は作られない (design §3.2: offer 評価に一本化)

import { describe, expect, it } from 'vitest'
import { makeEmptyV016State, withHouse, withPolity, withProvince } from '../testFixtures'
import { defaultConfig } from '../config/defaultConfig'
import { resolveImmediateStages } from './projectStageSystem'
import { addProjectToIndexMut } from '../mutations/projectMutations'
import { createProjectId } from '../types/ids'
import type { WorldState } from '../types/world'
import type { SubjugationProject } from '../types/project'
import type { PolityId, HouseId, ProvinceId, PersonId } from '../types/ids'

const attackerId = 'c-osj-atk' as PolityId
const targetId = 'c-osj-tgt' as PolityId
const attackerHouseId = 'h-osj-atk' as HouseId
const targetHouseId = 'h-osj-tgt' as HouseId
const provinceId = 'pr-osj-0' as ProvinceId
const supervisorId = 'pe-osj-0' as PersonId
const projectId = createProjectId(1)

function setupWorld(): WorldState {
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

function makeSubjugationProject(overrides: Partial<SubjugationProject> = {}): SubjugationProject {
  return {
    id: projectId,
    owner: { kind: 'polity', id: attackerId },
    origin: { kind: 'system', reasonKey: 'test' },
    kind: 'wage_subjugation',
    creatorPersonId: supervisorId,
    supervisorPersonId: supervisorId,
    status: 'active',
    progress: 0,
    targetProgress: 100,
    currentStageKey: 'open_diplomatic_play',
    createdWeek: 0,
    reasonIds: [],
    counterpartyPolityId: targetId,
    preparation: 10,
    leverage: 5,
    commitment: 5,
    ...overrides,
  }
}

function withProject(state: WorldState, project: SubjugationProject): WorldState {
  const ws: WorldState = {
    ...state,
    projects: { ...state.projects, [project.id]: project },
    projectIndex: {
      byOwner: { ...state.projectIndex.byOwner },
      byAim: { ...state.projectIndex.byAim },
      byParentProject: { ...state.projectIndex.byParentProject },
      byCreatorPerson: { ...state.projectIndex.byCreatorPerson },
      bySupervisorPerson: { ...state.projectIndex.bySupervisorPerson },
      byRelatedEntity: { ...state.projectIndex.byRelatedEntity },
    },
  }
  addProjectToIndexMut(ws, project)
  return ws
}

describe('resolveOpenDiplomaticPlay (wage_subjugation)', () => {
  it('play を生成し project.diplomaticPlayId をセットするが、Pressure は作らない', () => {
    let ws = setupWorld()
    ws = withProject(ws, makeSubjugationProject())

    resolveImmediateStages(ws, defaultConfig, projectId, ws.absoluteWeek)

    const project = ws.projects[projectId] as SubjugationProject | undefined
    expect(project).toBeDefined()
    expect(project?.diplomaticPlayId).toBeDefined()
    expect(project?.currentStageKey).toBe('negotiate')

    const playId = project!.diplomaticPlayId!
    const play = ws.diplomaticPlays[playId]
    expect(play).toBeDefined()
    expect(play?.kind).toBe('subjugation')
    expect(play?.target).toEqual({ kind: 'polity', id: targetId })

    // v0.67: 征服戦争は Pressure を経由しない (respond_to_pressure の land/tax 専用経路に載せない)。
    expect(Object.keys(ws.pressures)).toHaveLength(0)
  })
})
