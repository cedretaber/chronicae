import { describe, it, expect } from 'vitest'
import {
  makeEmptyV016State,
  withHouse,
  withPolity,
  withHolding,
  withProvince,
} from '../testFixtures'
import { defaultConfig } from '../config/defaultConfig'
import { createDiplomaticPlayFromProjectMut, buildExistingPlayKeys } from './diplomaticPlayCreation'
import { classifySettledOutcome } from '../tick/diplomaticPlayHelpers'
import { validateOffer } from '../tick/diplomaticOfferEvaluation'
import type { SubjugationProject } from '../types/project'
import type { DiplomaticPlay, DiplomaticOffer } from '../types/diplomaticPlay'
import type { CreateSimEventInput } from '../tick/context'
import {
  createProjectId,
  createDiplomaticPlayId,
  createDiplomaticOfferId,
  createHoldingId,
} from '../types/ids'
import type { PolityId, HouseId, ProvinceId, PersonId } from '../types/ids'

// v0.67 征服戦争 (subjugation-war-design.md §1): subjugation play kind / submit_polity demand /
//   play 生成 (createSubjugationPlayFromProjectMut) の単体テスト (Task 4)。

const attackerId = 'c-subjplay-atk' as PolityId
const targetId = 'c-subjplay-tgt' as PolityId
const attackerHouseId = 'h-subjplay-atk' as HouseId
const targetHouseId = 'h-subjplay-tgt' as HouseId
const provinceId = 'pr-subjplay-0' as ProvinceId
const supervisorId = 'pe-subjplay-0' as PersonId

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

function makeProject(overrides: Partial<SubjugationProject> = {}): SubjugationProject {
  return {
    id: createProjectId(1),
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

function collectEmits(): {
  events: CreateSimEventInput[]
  emit: (e: CreateSimEventInput) => void
} {
  const events: CreateSimEventInput[] = []
  return { events, emit: (e) => events.push(e) }
}

describe('createDiplomaticPlayFromProjectMut (wage_subjugation)', () => {
  it('正常系: play + submit_polity offer が生成される', () => {
    const s = setupWorld()
    const project = makeProject()
    const { emit, events } = collectEmits()
    const result = createDiplomaticPlayFromProjectMut(s, defaultConfig, project, new Set(), emit)

    expect(result.kind).toBe('created')
    if (result.kind !== 'created') return

    const play = s.diplomaticPlays[result.playId]
    expect(play).toBeDefined()
    expect(play!.kind).toBe('subjugation')
    expect(play!.initiator).toEqual({ kind: 'polity', id: attackerId })
    expect(play!.target).toEqual({ kind: 'polity', id: targetId })
    expect(play!.issue).toEqual({ kind: 'subjugation', targetPolityId: targetId })
    expect(play!.initiatorPreparation).toBe(10)
    expect(play!.initiatorLeverage).toBe(5)
    expect(play!.initiatorCommitment).toBe(5)

    const offer = s.diplomaticOffers[play!.currentOfferId!]
    expect(offer).toBeDefined()
    expect(offer!.demands).toEqual([
      { kind: 'submit_polity', targetPolityId: targetId, winnerPolityId: attackerId },
    ])

    expect(events).toHaveLength(1)
    expect(events[0]!.messageKey).toBe('diplomatic_play.started_subjugation')
  })

  it('commonwealth target (ownerHouseId 不在) は即座に infeasible (v0.69)', () => {
    let s = setupWorld()
    const { ownerHouseId: _omit, ...rest } = s.polities[targetId]!
    void _omit
    s = withPolity(s, targetId, rest)
    const project = makeProject()
    const result = createDiplomaticPlayFromProjectMut(
      s,
      defaultConfig,
      project,
      new Set(),
      () => {},
    )
    expect(result).toEqual({ kind: 'infeasible', reason: 'target_unavailable' })
  })

  it('同一統治家 (politiesShareOwnerHouse) は即座に infeasible (v0.69)', () => {
    let s = setupWorld()
    s = withPolity(s, targetId, { ...s.polities[targetId]!, ownerHouseId: attackerHouseId })
    const project = makeProject()
    const result = createDiplomaticPlayFromProjectMut(
      s,
      defaultConfig,
      project,
      new Set(),
      () => {},
    )
    expect(result).toEqual({ kind: 'infeasible', reason: 'target_unavailable' })
  })

  it('既存 play と同一 dedupeKey なら duplicate', () => {
    const s = setupWorld()
    const project = makeProject()
    const existingPlayKeys = buildExistingPlayKeys(s)
    const first = createDiplomaticPlayFromProjectMut(
      s,
      defaultConfig,
      project,
      existingPlayKeys,
      () => {},
    )
    expect(first.kind).toBe('created')

    const second = createDiplomaticPlayFromProjectMut(
      s,
      defaultConfig,
      makeProject({ id: createProjectId(2) }),
      existingPlayKeys,
      () => {},
    )
    expect(second).toEqual({ kind: 'duplicate' })
  })
})

describe('classifySettledOutcome (submit_polity)', () => {
  it('submit_polity 入り offer は demands_met', () => {
    const offer: DiplomaticOffer = {
      id: createDiplomaticOfferId(0),
      playId: createDiplomaticPlayId(0),
      proposedBy: { kind: 'polity', id: attackerId },
      demands: [{ kind: 'submit_polity', targetPolityId: targetId, winnerPolityId: attackerId }],
      status: 'accepted',
      createdWeek: 0,
      reasonIds: [],
    }
    expect(classifySettledOutcome(offer)).toBe('demands_met')
  })
})

describe('validateOffer (subjugation issue)', () => {
  function makeSubjugationPlay(): DiplomaticPlay {
    return {
      id: createDiplomaticPlayId(0),
      kind: 'subjugation',
      initiator: { kind: 'polity', id: attackerId },
      target: { kind: 'polity', id: targetId },
      issue: { kind: 'subjugation', targetPolityId: targetId },
      status: 'active',
      startedWeek: 0,
      deadlineWeek: 48,
      progress: 0,
      tension: 20,
      initiatorPreparation: 0,
      initiatorLeverage: 0,
      initiatorCommitment: 0,
      targetPreparation: 0,
      targetLeverage: 0,
      targetCommitment: 0,
      initiatorSupporters: [],
      targetSupporters: [],
      initiatorActiveTaskIds: [],
      targetActiveTaskIds: [],
      offerHistoryIds: [],
    }
  }

  it('subjugation play に transfer_land_contract demand を含む offer は invalid', () => {
    let s = setupWorld()
    const holdingId = createHoldingId(0)
    s = withHolding(s, holdingId, provinceId)
    const play = makeSubjugationPlay()
    const offer: DiplomaticOffer = {
      id: createDiplomaticOfferId(0),
      playId: play.id,
      proposedBy: play.initiator,
      demands: [{ kind: 'transfer_land_contract', holdingId, toPolityId: attackerId }],
      status: 'pending',
      createdWeek: 0,
      reasonIds: [],
    }
    const result = validateOffer(s, defaultConfig, play, offer)
    expect(result).toEqual({ valid: false, reason: 'unsupported_demand_combination' })
  })

  it('submit_polity demand の targetPolityId が issue と一致すれば valid', () => {
    const s = setupWorld()
    const play = makeSubjugationPlay()
    const offer: DiplomaticOffer = {
      id: createDiplomaticOfferId(0),
      playId: play.id,
      proposedBy: play.initiator,
      demands: [{ kind: 'submit_polity', targetPolityId: targetId, winnerPolityId: attackerId }],
      status: 'pending',
      createdWeek: 0,
      reasonIds: [],
    }
    const result = validateOffer(s, defaultConfig, play, offer)
    expect(result).toEqual({ valid: true })
  })
})
