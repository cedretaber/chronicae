import { describe, it, expect } from 'vitest'
import { progressRevoltNegotiation, applyUnrestConcession } from './diplomaticPlayRevolt'
import { runWarCreationSystem } from './warCreationSystem'
import { runPeaceSettlementSystem } from './peaceSettlementSystem'
import { runCancelOrphanedWarsSystem } from './cancelOrphanedWarsSystem'
import { runPolityOwnerConsistencySystem } from './polityOwnerConsistencySystem'
import {
  makeEmptyV016State,
  withHouse,
  withPerson,
  withPolity,
  withPolityLeader,
  withProvince,
  bindProvinceToHouseViaPolity,
} from '../testFixtures'
import {
  applyLandContractTransferPlan,
  createChildLandContract,
} from '../mutations/landContractMutations'
import {
  dissolveNegotiatingCommonwealth,
  selectOrCreateCommonwealthLeader,
  suppressRevolt,
} from '../mutations/worldStructureMutations'
import { markPersonDeadWithInheritance } from '../mutations/politicalRightInheritance'
import { getPolityLeader } from '../selectors/officeSelectors'
import { getHoldingTerminalPolityId } from '../selectors/landContractSelectors'
import { createRng } from '../rng/rng'
import { defaultConfig } from '../config/defaultConfig'
import { createTickContext, type TickContext } from './context'
import type { Crisis } from '../types/crisis'
import type { DiplomaticPlay } from '../types/diplomaticPlay'
import type {
  DiplomaticPlayId,
  HoldingId,
  HouseId,
  LandContractId,
  PersonId,
  PolityId,
  ProvinceId,
} from '../types/ids'
import type { WorldState } from '../types/world'

// v0.69: 民衆叛乱が勝敗以外で終わる経路と、処刑・廃絶の後始末。

const PR = 'pr-1' as ProvinceId
const LORD = 'c-lord' as PolityId
const OTHER = 'c-other' as PolityId
const CW = 'c-zcw' as PolityId
const HOUSE = 'h-1' as HouseId
const REBEL_HOUSE = 'h-rebel' as HouseId
const LEADER = 'pe-rebel' as PersonId
const PLAY = 'dpl-1' as DiplomaticPlayId

function ctxOf(state: WorldState, seed = 'revolt'): TickContext {
  const config = { ...defaultConfig, winChanceWarGateEnabled: false }
  return createTickContext({ state, rng: createRng(seed), config })
}

function makePlay(holdingId: HoldingId, targetContractId: LandContractId): DiplomaticPlay {
  return {
    id: PLAY,
    kind: 'revolt_negotiation',
    initiator: { kind: 'polity', id: CW },
    target: { kind: 'polity', id: LORD },
    primaryDemand: { kind: 'secession', holdingId, targetContractId, claimantPopClass: 'lower' },
    status: 'active',
    startedWeek: 0,
    deadlineWeek: 0,
    progress: 0,
    tension: 0,
    initiatorDelegatePersonId: LEADER,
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

function makeNegotiating(lordRank: 2 | 5 = 2): { state: WorldState; holdingId: HoldingId } {
  let s = makeEmptyV016State()
  s = withProvince(s, PR)
  s = withHouse(s, HOUSE, { seatProvinceId: PR })
  s = withHouse(s, REBEL_HOUSE, { seatProvinceId: PR })
  s = withPerson(s, LEADER, { houseId: REBEL_HOUSE, wealth: 70 })
  s = withPolity(s, LORD, { rank: lordRank, capitalProvinceId: PR, treasury: 100 })
  s = withPolity(s, OTHER, { rank: 2, capitalProvinceId: PR })
  s = bindProvinceToHouseViaPolity(s, PR, LORD, HOUSE)
  const holdingId = s.provinces[PR]!.holdingIds[0]!
  s = withPolity(s, CW, {
    rank: 5,
    kind: 'commonwealth',
    capitalProvinceId: PR,
    treasury: 30,
    origin: {
      kind: 'popular_revolt',
      originalPolityId: LORD,
      provinceId: PR,
      holdingIds: [holdingId],
      popClass: 'lower',
      leaderPersonId: LEADER,
      startedWeek: 0,
    },
    revoltState: { kind: 'negotiating', diplomaticPlayId: PLAY },
  })
  s = withPolityLeader(s, CW, LEADER)
  const contractId = s.landContractIndex.byHolding[holdingId]![0]!
  s.diplomaticPlays[PLAY] = makePlay(holdingId, contractId)
  return { state: s, holdingId }
}

// 実際の蜂起と同じ経路で、占拠契約・不履行・戦争まで作る。
function makeRevoltWar(): { state: WorldState; holdingId: HoldingId } {
  const { state, holdingId } = makeNegotiating()
  const escalated = progressRevoltNegotiation(ctxOf(state), state.diplomaticPlays[PLAY]!)
  return { state: runWarCreationSystem(escalated).state, holdingId }
}

function theWar(state: WorldState) {
  const war = Object.values(state.wars)[0]
  if (!war) throw new Error('no war')
  return war
}

describe('勝敗のつかない叛乱の決着', () => {
  it('蜂起した戦争は当事者が揃っている限り stale にならない', () => {
    const { state } = makeRevoltWar()
    expect(theWar(runPeaceSettlementSystem(ctxOf(state)).state).status).toBe('active')
  })

  it('時間切れの白紙和平で占拠地を保っていれば独立が確立する', () => {
    const { state, holdingId } = makeRevoltWar()
    state.absoluteWeek += defaultConfig.maxWarDurationWeeks
    const next = runPeaceSettlementSystem(ctxOf(state)).state
    expect(theWar(next).status).toBe('white_peace')
    expect(next.polities[CW]?.revoltState?.kind).toBe('established')
    expect(getHoldingTerminalPolityId(next, holdingId)).toBe(CW)
    expect(next.landContractIndex.byHolding[holdingId]).toHaveLength(1)
  })

  it('戦争が中止されたときも決着する', () => {
    const { state } = makeRevoltWar()
    state.polities[LORD] = { ...state.polities[LORD]!, active: false }
    const next = runCancelOrphanedWarsSystem(ctxOf(state)).state
    expect(theWar(next).status).toBe('cancelled')
    expect(next.polities[CW]?.revoltState?.kind).toBe('established')
  })

  it('開戦が見送られ占拠地も失った共和国は鎮圧される', () => {
    const { state, holdingId } = makeRevoltWar()
    state.wars = {}
    const occupation = state.landContractIndex.byHolding[holdingId]![1]!
    const lost = applyLandContractTransferPlan(
      state,
      { kind: 'swap_grantee', contractId: occupation },
      { holdingId, toPolityId: OTHER, provinceId: PR },
    )
    const next = runCancelOrphanedWarsSystem(ctxOf(lost)).state
    expect(next.polities[CW]?.active).toBe(false)
    expect(getHoldingTerminalPolityId(next, holdingId)).toBe(OTHER)
  })

  it('確立時、当事者の替わった不履行では無関係な国の契約を取り除かない', () => {
    const { state, holdingId } = makeRevoltWar()
    const root = state.landContractIndex.byHolding[holdingId]![0]!
    const moved = applyLandContractTransferPlan(
      state,
      { kind: 'swap_grantee', contractId: root },
      { holdingId, toPolityId: OTHER, provinceId: PR },
    )
    const next = runPeaceSettlementSystem(ctxOf(moved)).state
    expect(theWar(next).status).toBe('white_peace')
    expect(next.landContracts[root]?.granteePolityId).toBe(OTHER)
    expect(next.polities[CW]?.revoltState?.kind).toBe('established')
    expect(Object.values(next.landContractDefaults).map((d) => d.status)).toEqual(['cancelled'])
  })

  it('鎮圧時、第三者の手に渡った契約を取り除かない', () => {
    const { state, holdingId } = makeRevoltWar()
    const occupation = state.landContractIndex.byHolding[holdingId]![1]!
    const moved = applyLandContractTransferPlan(
      state,
      { kind: 'swap_grantee', contractId: occupation },
      { holdingId, toPolityId: OTHER, provinceId: PR },
    )
    const result = suppressRevolt(ctxOf(moved), {
      commonwealthPolityId: CW,
      revoltDefaultIds: Object.values(moved.landContractDefaults).map((d) => d.id),
      holdingIds: [holdingId],
    })
    if (!result.ok) throw new Error('suppressRevolt failed')
    expect(result.value.ctx.state.landContracts[occupation]?.granteePolityId).toBe(OTHER)
  })
})

describe('蜂起の相手国 (war 9)', () => {
  it('交渉中に土地の持ち主が替わっていたら、戦争の相手も現在の持ち主になる', () => {
    const { state, holdingId } = makeNegotiating()
    const root = state.landContractIndex.byHolding[holdingId]![0]!
    const moved = applyLandContractTransferPlan(
      state,
      { kind: 'swap_grantee', contractId: root },
      { holdingId, toPolityId: OTHER, provinceId: PR },
    )
    const escalated = progressRevoltNegotiation(ctxOf(moved), moved.diplomaticPlays[PLAY]!)
    const next = runWarCreationSystem(escalated).state
    expect(theWar(next).defender.participants[0]?.actor).toEqual({ kind: 'polity', id: OTHER })
    expect(theWar(runPeaceSettlementSystem(ctxOf(next)).state).status).toBe('active')
  })

  it('入力 state の POP を書き換えない (war 8)', () => {
    const { state } = makeNegotiating()
    const popGroups = state.popGroups
    const next = progressRevoltNegotiation(ctxOf(state), state.diplomaticPlays[PLAY]!)
    expect(next.state.popGroups).not.toBe(popGroups)
    expect(next.state.popIndex.byHolding).not.toBe(state.popIndex.byHolding)
  })
})

describe('処刑と廃絶の後始末 (land 15 / people 7)', () => {
  it('処刑された指導者の財産と国庫は鎮圧した国へ移り、死因と訃報が残る', () => {
    const { state } = makeNegotiating()
    const result = dissolveNegotiatingCommonwealth(ctxOf(state), {
      commonwealthPolityId: CW,
      leaderOutcome: 'executed',
    })
    if (!result.ok) throw new Error('dissolve failed')
    const next = result.value.ctx
    expect(next.state.persons[LEADER]).toMatchObject({
      alive: false,
      wealth: 0,
      deathCircumstance: 'executed',
    })
    expect(next.state.polities[LORD]?.treasury).toBe(200)
    expect(next.state.polities[CW]?.treasury).toBe(0)
    expect(next.deathsThisTick).toEqual([LEADER])
    const died = next.events.filter((e) => e.type === 'IMPORTANT_PERSON_DIED')
    expect(died.map((e) => e.messageKey)).toEqual(['person.executed'])
  })

  it('土地を失った確立済みの共和国は廃絶され、国庫は残らない (core 3)', () => {
    const { state } = makeNegotiating()
    state.polities[CW] = { ...state.polities[CW]!, revoltState: { kind: 'established' } }
    const next = runPolityOwnerConsistencySystem(ctxOf(state)).state
    expect(next.polities[CW]).toMatchObject({ active: false, treasury: 0 })
    expect(next.polities[CW]?.revoltState).toBeUndefined()
    expect(next.polities[LORD]?.treasury).toBe(130)
  })

  it('交渉中の共和国は土地がなくても存続する (core 3)', () => {
    const { state } = makeNegotiating()
    const next = runPolityOwnerConsistencySystem(ctxOf(state)).state
    expect(next.polities[CW]?.active).toBe(true)
  })
})

describe('国内反乱の鎮圧と首謀者', () => {
  it('交渉中に首謀者が死ぬと後任が立ち、開戦しても後任が首謀者になる', () => {
    const { state } = makeNegotiating()
    const dead = markPersonDeadWithInheritance(state, defaultConfig, LEADER)
    if (!dead.ok) throw new Error(dead.error.message)
    expect(getPolityLeader(dead.value, CW)).toBeUndefined()

    const after = runPolityOwnerConsistencySystem(ctxOf(dead.value))
    const successor = getPolityLeader(after.state, CW)
    expect(successor).toBeDefined()
    expect(after.state.persons[successor!]?.alive).toBe(true)
    expect(after.state.polities[CW]?.origin).toMatchObject({ leaderPersonId: successor })
    const again = runPolityOwnerConsistencySystem({ ...after })
    expect(getPolityLeader(again.state, CW)).toBe(successor)

    const war = runWarCreationSystem(
      progressRevoltNegotiation(after, after.state.diplomaticPlays[PLAY]!),
    ).state
    expect(theWar(war).warGoals[0]).toMatchObject({ leaderPersonId: successor })
  })

  it('反乱戦争中に首謀者が死ぬと、その場で鎮圧されて指導者のいない国を残さない', () => {
    const { state } = makeRevoltWar()
    const dead = markPersonDeadWithInheritance(state, defaultConfig, LEADER)
    if (!dead.ok) throw new Error(dead.error.message)
    const settled = runPeaceSettlementSystem(ctxOf(dead.value)).state
    expect(theWar(settled).status).toBe('defender_won')
    expect(settled.polities[CW]?.active).toBe(false)
  })

  it('処刑時に受け取る国が消滅していても、死者に財産を残さない', () => {
    const { state } = makeNegotiating()
    const gone: WorldState = {
      ...state,
      polities: { ...state.polities, [LORD]: { ...state.polities[LORD]!, active: false } },
    }
    const result = dissolveNegotiatingCommonwealth(ctxOf(gone), {
      commonwealthPolityId: CW,
      leaderOutcome: 'executed',
    })
    if (!result.ok) throw new Error(result.error.message)
    expect(result.value.ctx.state.persons[LEADER]?.wealth).toBe(0)
    // 受け取り手がいないので共和国の国庫に残る (指導者の 70 + 国庫 30)
    expect(result.value.ctx.state.polities[CW]?.treasury).toBe(100)
  })

  it('首謀者は赦免されることも処刑されることもある (land 6)', () => {
    const outcomes = new Set<string>()
    for (let i = 0; i < 40; i++) {
      const { state } = makeNegotiating(5)
      const next = progressRevoltNegotiation(ctxOf(state, `r${i}`), state.diplomaticPlays[PLAY]!)
      const ev = next.events.find((e) => e.type === 'REVOLT_SUPPRESSED')
      if (ev) outcomes.add(ev.messageKey)
    }
    expect([...outcomes].sort()).toEqual([
      'revolt.suppressed_executed',
      'revolt.suppressed_pardoned',
    ])
  })

  it('子どもは首謀者に選ばれない (land 14)', () => {
    let s = makeEmptyV016State()
    const child = 'pe-child' as PersonId
    s = withPerson(s, child, { houseId: 'h-none' as HouseId, age: 9, lifeStage: 'childhood' })
    const homeless = { ...s.persons[child]! }
    delete homeless.houseId
    s = { ...s, persons: { [child]: homeless } }
    const result = selectOrCreateCommonwealthLeader(ctxOf(s))
    expect(result.created).toBe(true)
    expect(result.personId).not.toBe(child)
  })
})

describe('減税の譲歩 (land 13)', () => {
  it('下限より低い税率を引き上げない', () => {
    const { state, holdingId } = makeNegotiating()
    const child = createChildLandContract(state, {
      provinceId: PR,
      parentContractId: state.landContractIndex.byHolding[holdingId]![0]!,
      granteePolityId: CW,
      taxRateToGrantor: 0.02,
      holdingId,
    })
    const crisis = {
      holdingId,
      demand: { kind: 'tax_relief', claimantPopClass: 'lower' },
    } as unknown as Crisis
    const next = applyUnrestConcession(ctxOf(child.state), crisis)
    expect(next.state.landContracts[child.contractId]?.terms.taxRateToGrantor).toBe(0.02)
  })
})
