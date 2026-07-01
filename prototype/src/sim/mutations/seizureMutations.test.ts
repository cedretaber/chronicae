import { describe, it, expect } from 'vitest'
import {
  makeEmptyV016State,
  withProvince,
  withPolity,
  withHouse,
  bindProvinceToHouseViaPolity,
} from '../testFixtures'
import { defaultConfig } from '../config/defaultConfig'
import type { WorldState } from '../types/world'
import type {
  HouseId,
  PolityId,
  ProvinceId,
  HoldingId,
  ProjectId,
  AimId,
  PersonId,
} from '../types/ids'
import type { ExecuteSeizureProject } from '../types/project'
import {
  createSeizureProcessMut,
  updateSeizureProgressMut,
  resolveSeizureSuccessMut,
  resolveSeizureFailureMut,
} from './seizureMutations'

function buildWorld() {
  let s = makeEmptyV016State()
  const provinceId = 'pr-1' as ProvinceId
  const defenderPolityId = 'c-defender' as PolityId
  const aggressorPolityId = 'c-aggressor' as PolityId
  const defenderHouseId = 'h-defender' as HouseId
  const aggressorHouseId = 'h-aggressor' as HouseId

  s = withProvince(s, provinceId)
  s = withHouse(s, defenderHouseId, { seatProvinceId: provinceId })
  s = withHouse(s, aggressorHouseId, { seatProvinceId: provinceId })
  s = withPolity(s, defenderPolityId, { rank: 2, capitalProvinceId: provinceId })
  s = withPolity(s, aggressorPolityId, { rank: 2, capitalProvinceId: provinceId })
  s = bindProvinceToHouseViaPolity(s, provinceId, defenderPolityId, defenderHouseId)
  const holdingId = s.provinces[provinceId]?.holdingIds[0] as HoldingId
  return { state: s, defenderPolityId, aggressorPolityId, provinceId, holdingId }
}

function withExecuteSeizureProject(
  state: WorldState,
  id: ProjectId,
  aggressorPolityId: PolityId,
  defenderPolityId: PolityId,
  holdingId: HoldingId,
): WorldState {
  const project: ExecuteSeizureProject = {
    id,
    owner: { kind: 'polity', id: aggressorPolityId },
    origin: { kind: 'system', reasonKey: 'test' },
    kind: 'execute_seizure',
    creatorPersonId: 'pe-0' as PersonId,
    supervisorPersonId: 'pe-0' as PersonId,
    status: 'active',
    progress: 0,
    targetProgress: 100,
    currentStageKey: 'execute_project',
    createdWeek: 0,
    reasonIds: [],
    holdingId,
    defenderPolityId,
  }
  return { ...state, projects: { ...state.projects, [id]: project } }
}

describe('createSeizureProcessMut', () => {
  it('creates a SeizureProcess with zeroed progress and populates the index', () => {
    const { state, aggressorPolityId, defenderPolityId, holdingId } = buildWorld()
    const aggressorProjectId = 'proj-1' as ProjectId
    const draft = withExecuteSeizureProject(
      state,
      aggressorProjectId,
      aggressorPolityId,
      defenderPolityId,
      holdingId,
    )

    const id = createSeizureProcessMut(
      draft,
      defaultConfig,
      aggressorPolityId,
      defenderPolityId,
      holdingId,
      'ai-test' as AimId,
      aggressorProjectId,
      100,
    )

    const process = draft.seizureProcesses[id]
    expect(process).toBeDefined()
    expect(process?.status).toBe('active')
    expect(process?.aggressorProgress).toBe(0)
    expect(process?.defenderProgress).toBe(0)
    expect(process?.aggressorProgressRate).toBeGreaterThan(0)
    expect(process?.defenderProgressRate).toBeGreaterThan(0)
    expect(process?.deadlineWeek).toBe(100 + defaultConfig.seizureDeadlineWeeks)
    expect(draft.seizureProcessIndex.byHolding[holdingId as string]).toBe(id)
    expect(draft.seizureProcessIndex.byAggressor[aggressorPolityId as string]).toEqual([id])
    expect(draft.seizureProcessIndex.byDefender[defenderPolityId as string]).toEqual([id])
  })
})

describe('updateSeizureProgressMut', () => {
  it('adds to aggressorProgress / defenderProgress independently', () => {
    const { state, aggressorPolityId, defenderPolityId, holdingId } = buildWorld()
    const aggressorProjectId = 'proj-1' as ProjectId
    const draft = withExecuteSeizureProject(
      state,
      aggressorProjectId,
      aggressorPolityId,
      defenderPolityId,
      holdingId,
    )
    const id = createSeizureProcessMut(
      draft,
      defaultConfig,
      aggressorPolityId,
      defenderPolityId,
      holdingId,
      'ai-test' as AimId,
      aggressorProjectId,
      0,
    )

    updateSeizureProgressMut(draft, id, 'aggressor', 10)
    updateSeizureProgressMut(draft, id, 'defender', 4)

    expect(draft.seizureProcesses[id]?.aggressorProgress).toBe(10)
    expect(draft.seizureProcesses[id]?.defenderProgress).toBe(4)
  })

  it('is a no-op on an already-terminal SeizureProcess', () => {
    const { state, aggressorPolityId, defenderPolityId, holdingId } = buildWorld()
    const aggressorProjectId = 'proj-1' as ProjectId
    const draft = withExecuteSeizureProject(
      state,
      aggressorProjectId,
      aggressorPolityId,
      defenderPolityId,
      holdingId,
    )
    const id = createSeizureProcessMut(
      draft,
      defaultConfig,
      aggressorPolityId,
      defenderPolityId,
      holdingId,
      'ai-test' as AimId,
      aggressorProjectId,
      0,
    )
    resolveSeizureFailureMut(draft, id)
    updateSeizureProgressMut(draft, id, 'aggressor', 10)
    expect(draft.seizureProcesses[id]?.aggressorProgress).toBe(0)
  })
})

describe('resolveSeizureSuccessMut', () => {
  it('transfers the holding, grants the defender a claim, sets grace period, terminates the project, and clears the index', () => {
    const { state, aggressorPolityId, defenderPolityId, holdingId } = buildWorld()
    const aggressorProjectId = 'proj-1' as ProjectId
    const draft = withExecuteSeizureProject(
      state,
      aggressorProjectId,
      aggressorPolityId,
      defenderPolityId,
      holdingId,
    )
    const id = createSeizureProcessMut(
      draft,
      defaultConfig,
      aggressorPolityId,
      defenderPolityId,
      holdingId,
      'ai-test' as AimId,
      aggressorProjectId,
      100,
    )

    resolveSeizureSuccessMut(draft, defaultConfig, id, 200)

    // land contract actually moved to the aggressor
    expect(draft.holdingTerminalPolityCache[holdingId]).toBe(aggressorPolityId)

    // defender gets a seizure_loss Claim on the lost holding
    const claimIds = draft.claimIndex.byClaimant[defenderPolityId as string] ?? []
    expect(claimIds.length).toBe(1)
    const claim = draft.claims[claimIds[0]!]
    expect(claim?.holdingId).toBe(holdingId)
    expect(claim?.origin).toEqual({ kind: 'seizure_loss', seizureProcessId: id })
    expect(claim?.strength).toBe(defaultConfig.claimSeizureLossStrength)

    // grace period set on the transferred holding
    expect(draft.holdings[holdingId]?.landClaimProtectedUntilWeek).toBe(
      200 + defaultConfig.landClaimGracePeriodYears * 48,
    )

    // aggressor's project is terminated
    const project = draft.projects[aggressorProjectId]
    expect(project?.status).toBe('cancelled')
    expect(project?.terminalReason).toBe('obligation_terminal')

    // process is terminal and removed from the index
    expect(draft.seizureProcesses[id]?.status).toBe('succeeded')
    expect(draft.seizureProcessIndex.byHolding[holdingId as string]).toBeUndefined()
    expect(draft.seizureProcessIndex.byAggressor[aggressorPolityId as string]).toBeUndefined()
    expect(draft.seizureProcessIndex.byDefender[defenderPolityId as string]).toBeUndefined()
  })

  it('is a no-op on an already-terminal SeizureProcess', () => {
    const { state, aggressorPolityId, defenderPolityId, holdingId } = buildWorld()
    const aggressorProjectId = 'proj-1' as ProjectId
    const draft = withExecuteSeizureProject(
      state,
      aggressorProjectId,
      aggressorPolityId,
      defenderPolityId,
      holdingId,
    )
    const id = createSeizureProcessMut(
      draft,
      defaultConfig,
      aggressorPolityId,
      defenderPolityId,
      holdingId,
      'ai-test' as AimId,
      aggressorProjectId,
      0,
    )
    resolveSeizureFailureMut(draft, id)
    resolveSeizureSuccessMut(draft, defaultConfig, id, 50)
    // still failed, not flipped to succeeded, no claim generated
    expect(draft.seizureProcesses[id]?.status).toBe('failed')
    expect(draft.claimIndex.byClaimant[defenderPolityId as string]).toBeUndefined()
  })
})

describe('resolveSeizureFailureMut', () => {
  it('marks the process failed and terminates both projects without transferring land', () => {
    const { state, aggressorPolityId, defenderPolityId, holdingId } = buildWorld()
    const aggressorProjectId = 'proj-1' as ProjectId
    const draft = withExecuteSeizureProject(
      state,
      aggressorProjectId,
      aggressorPolityId,
      defenderPolityId,
      holdingId,
    )
    const id = createSeizureProcessMut(
      draft,
      defaultConfig,
      aggressorPolityId,
      defenderPolityId,
      holdingId,
      'ai-test' as AimId,
      aggressorProjectId,
      0,
    )

    resolveSeizureFailureMut(draft, id)

    expect(draft.seizureProcesses[id]?.status).toBe('failed')
    expect(draft.holdingTerminalPolityCache[holdingId]).toBe(defenderPolityId)
    const project = draft.projects[aggressorProjectId]
    expect(project?.status).toBe('cancelled')
    expect(project?.terminalReason).toBe('obligation_terminal')
    expect(draft.seizureProcessIndex.byHolding[holdingId as string]).toBeUndefined()
  })
})
