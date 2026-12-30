import { describe, expect, it } from 'vitest'
import { decisionSubjectKey, type Aim } from '../types/goal'
import type { Project } from '../types/project'
import type { Task } from '../types/task'
import type { AimId, ProjectId, TaskId } from '../types/ids'
import { makeEmptyV016State } from '../testFixtures'
import {
  cancelTasksTargetingInactiveAims,
  cancelTasksTargetingMissingProjects,
} from './taskMutations'

const AIM = 'am-1' as AimId
const TASK = 'tk-1' as TaskId

function build(aimStatus: Aim['status']) {
  const owner = { kind: 'polity', id: 'c-1' }
  return {
    ...makeEmptyV016State(),
    aims: { [AIM]: { id: AIM, owner, status: aimStatus, activeTaskId: TASK } as unknown as Aim },
    tasks: {
      [TASK]: {
        id: TASK,
        owner,
        status: 'active',
        assigneePersonId: 'pe-1',
        targetRef: { kind: 'aim', id: AIM },
      } as unknown as Task,
    },
  }
}

describe('cancelTasksTargetingInactiveAims', () => {
  it('removes active tasks whose target aim was abandoned', () => {
    expect(cancelTasksTargetingInactiveAims(build('abandoned')).tasks[TASK]).toBeUndefined()
  })
  it('leaves the state untouched while the aim is active', () => {
    const state = build('active')
    expect(cancelTasksTargetingInactiveAims(state)).toBe(state)
  })
})

describe('cancelTasksTargetingMissingProjects', () => {
  const PROJECT = 'pr-1' as ProjectId
  const base = build('active')
  const state = {
    ...base,
    aimIndex: {
      ...base.aimIndex,
      byOwner: { [decisionSubjectKey(base.aims[AIM]!.owner)]: [AIM] },
    },
    tasks: {
      [TASK]: { ...base.tasks[TASK], targetRef: { kind: 'project', id: PROJECT } } as Task,
    },
  }

  it('removes active tasks whose target project is gone and releases the aim', () => {
    const next = cancelTasksTargetingMissingProjects(state)
    expect(next.tasks[TASK]).toBeUndefined()
    expect(next.aims[AIM]!.activeTaskId).toBeUndefined()
  })
  it('leaves the state untouched while the project exists', () => {
    const existing = { ...state, projects: { [PROJECT]: { id: PROJECT } as unknown as Project } }
    expect(cancelTasksTargetingMissingProjects(existing)).toBe(existing)
  })
})
