import { describe, expect, it } from 'vitest'
import type { Aim } from '../types/goal'
import type { Task } from '../types/task'
import type { AimId, TaskId } from '../types/ids'
import { makeEmptyV016State } from '../testFixtures'
import { cancelTasksTargetingInactiveAims } from './taskMutations'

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
