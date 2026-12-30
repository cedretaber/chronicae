import { describe, expect, it } from 'vitest'
import { runOfficeCompensationSystem } from './officeCompensationSystem'
import { createTickContext } from './context'
import { createRng } from '../rng/rng'
import { defaultConfig } from '../config/defaultConfig'
import { createOfficeAssignment } from '../mutations/officeMutations'
import { houseAttitudeKey } from '../helpers/attitudeHelpers'
import { makeEmptyV016State, withHouse, withPerson } from '../testFixtures'
import { createHouseId, createPersonId } from '../types/ids'

describe('v0.69 未払い俸給の好感度低下', () => {
  it('-100 を下回らない', () => {
    const houseId = createHouseId('h', 0)
    const holderId = createPersonId('pe', 1)
    const key = houseAttitudeKey(houseId)
    let state = makeEmptyV016State()
    state = withHouse(state, houseId, { wealth: 0 })
    state = withPerson(state, holderId, {
      houseId,
      attitudes: { [key]: { affection: -100, respect: -100 } },
    })
    state = createOfficeAssignment(state, { kind: 'house', id: houseId }, 'administrator', holderId)
    const out = runOfficeCompensationSystem(
      createTickContext({ state, config: defaultConfig, rng: createRng('t') }),
    ).state
    expect(Object.values(out.officeAssignments)[0]!.unpaidCount).toBe(1)
    expect(out.persons[holderId]!.attitudes[key]).toEqual({ affection: -100, respect: -100 })
  })
})
