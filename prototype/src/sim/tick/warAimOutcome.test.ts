import { describe, it, expect } from 'vitest'
import {
  makeEmptyV016State,
  withAim,
  withHouse,
  withPerson,
  withPolity,
  withPolityLeader,
  withProvince,
  bindProvinceToHouseViaPolity,
} from '../testFixtures'
import { createRng } from '../rng/rng'
import { defaultConfig } from '../config/defaultConfig'
import { createTickContext, type TickContext } from './context'
import type { DiplomaticPlay } from '../types/diplomaticPlay'
import type { WorldState } from '../types/world'
import type { War, WarGoal } from '../types/war'
import type {
  AimId,
  DiplomaticPlayId,
  HoldingId,
  HouseId,
  LandContractId,
  PersonId,
  PolityId,
  ProvinceId,
} from '../types/ids'
import { createWar } from '../mutations/warMutations'
import { createRegimentWithBarracksMut, mobilizeRegimentMut } from '../mutations/regimentMutations'
import {
  applyLandContractTransferPlan,
  createChildLandContract,
  planLandContractTransfer,
} from '../mutations/landContractMutations'
import { runWarCreationSystem } from './warCreationSystem'
import { runPeaceSettlementSystem } from './peaceSettlementSystem'
import { runAimOutcomeSystem } from './aimOutcomeSystem'
import { runWarSupplySystem } from './warSupplySystem'
import { checkLandContractsAndPersons } from './integrityLandPersonChecks'
import type { SimError } from '../mutations/errors'

// v0.69: 開戦から終戦までの間に前提が変わる戦争と、終戦時の aim への反映。

const P_ATT = 'pr-att' as ProvinceId
const P_DEF = 'pr-def' as ProvinceId
const ATT = 'c-att' as PolityId
const DEF = 'c-def' as PolityId
const THIRD = 'c-third' as PolityId
const H_ATT = 'h-att' as HouseId
const H_DEF = 'h-def' as HouseId
const AIM = 'aim-1' as AimId
const PLAY = 'dpl-1' as DiplomaticPlayId

function ctxOf(state: WorldState, overrides: Partial<typeof defaultConfig> = {}): TickContext {
  const config = { ...defaultConfig, winChanceWarGateEnabled: false, ...overrides }
  return createTickContext({ state, rng: createRng('war-aim'), config })
}

// ATT (rank 2) が DEF (rank 3) に holding を授けている世界。
function makeWorld(): { state: WorldState; holdingId: HoldingId; contractId: LandContractId } {
  let s = makeEmptyV016State()
  s = withProvince(s, P_ATT)
  s = withProvince(s, P_DEF)
  s = withHouse(s, H_ATT, { seatProvinceId: P_ATT })
  s = withHouse(s, H_DEF, { seatProvinceId: P_DEF })
  s = withPolity(s, ATT, { rank: 2, capitalProvinceId: P_ATT })
  s = withPolity(s, DEF, { rank: 3, capitalProvinceId: P_DEF, ownerHouseId: H_DEF })
  s = withPolity(s, THIRD, { rank: 3, capitalProvinceId: P_ATT })
  s = bindProvinceToHouseViaPolity(s, P_ATT, ATT, H_ATT)
  s = bindProvinceToHouseViaPolity(s, P_DEF, ATT, H_ATT)
  const holdingId = s.provinces[P_DEF]!.holdingIds[0]!
  const child = createChildLandContract(s, {
    provinceId: P_DEF,
    parentContractId: s.landContractIndex.byHolding[holdingId]![0]!,
    granteePolityId: DEF,
    taxRateToGrantor: 0.2,
    holdingId,
  })
  s = withAim(child.state, AIM, { kind: 'polity', id: ATT }, 'demand_tax_increase_from_vassal', {
    targetProgress: 100,
    activeDiplomaticPlayId: PLAY,
  })
  return { state: s, holdingId, contractId: child.contractId }
}

function escalatedTaxPlay(
  state: WorldState,
  holdingId: HoldingId,
  contractId: LandContractId,
): DiplomaticPlay {
  return {
    id: PLAY,
    kind: 'contract_tax_revision',
    initiator: { kind: 'polity', id: ATT },
    target: { kind: 'polity', id: DEF },
    aimId: AIM,
    issue: {
      kind: 'contract_tax_revision',
      holdingId,
      landContractId: contractId,
      baseTaxRateToGrantor: 0.2,
      desiredTaxRateToGrantor: 0.3,
      direction: 'increase',
    },
    status: 'escalated',
    startedWeek: state.absoluteWeek,
    deadlineWeek: state.absoluteWeek + 48,
    progress: 0,
    tension: 100,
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

function theWar(state: WorldState): War {
  const war = Object.values(state.wars)[0]
  if (!war) throw new Error('no war')
  return war
}

function moveContract(
  state: WorldState,
  holdingId: HoldingId,
  contractId: LandContractId,
): WorldState {
  return applyLandContractTransferPlan(
    state,
    { kind: 'swap_grantee', contractId },
    { holdingId, toPolityId: THIRD, provinceId: P_DEF },
  )
}

describe('戦争と aim (goals 8)', () => {
  function declare(): TickContext {
    const { state, holdingId, contractId } = makeWorld()
    state.diplomaticPlays[PLAY] = escalatedTaxPlay(state, holdingId, contractId)
    return runAimOutcomeSystem(runWarCreationSystem(ctxOf(state)))
  }

  it('宣戦しただけでは aim は進まない', () => {
    const next = declare().state
    expect(theWar(next).aimId).toBe(AIM)
    expect(next.aims[AIM]).toMatchObject({
      progress: 0,
      successfulProjectCount: 0,
      failedProjectCount: 0,
    })
    expect(next.aims[AIM]?.activeDiplomaticPlayId).toBeUndefined()
  })

  for (const [status, score, elapsed, success, failure] of [
    ['attacker_won', 1000, 4, 1, 0],
    ['defender_won', -1000, 4, 0, 1],
    ['white_peace', 0, defaultConfig.maxWarDurationWeeks, 0, 0],
  ] as [War['status'], number, number, number, number][]) {
    it(`終戦時に勝敗で決まる: ${status}`, () => {
      const { state } = declare()
      const war = theWar(state)
      state.diplomaticPlays = {}
      state.wars[war.id] = { ...war, warScore: score }
      state.absoluteWeek += elapsed
      const settled = runPeaceSettlementSystem(ctxOf(state))
      expect(theWar(settled.state).status).toBe(status)
      const next = runAimOutcomeSystem(settled)
      expect(next.state.aims[AIM]).toMatchObject({
        successfulProjectCount: success,
        failedProjectCount: failure,
        progress: success * defaultConfig.aimProgressGainLandOrContractProject,
      })

      // 翌月に数え直さない
      next.state.absoluteWeek += 4
      expect(runAimOutcomeSystem(next).state.aims[AIM]).toEqual(next.state.aims[AIM])
    })
  }
})

describe('税率改定の当事者 (war 5)', () => {
  it('交渉中に契約の持ち主が替わったら開戦しない', () => {
    const { state, holdingId, contractId } = makeWorld()
    const moved = moveContract(state, holdingId, contractId)
    moved.diplomaticPlays[PLAY] = escalatedTaxPlay(moved, holdingId, contractId)
    const next = runWarCreationSystem(ctxOf(moved)).state
    expect(Object.keys(next.wars)).toHaveLength(0)
    expect(next.diplomaticPlays[PLAY]?.status).toBe('cancelled')
  })

  it('開戦後に持ち主が替わったら、勝っても第三者の税率を変えず白紙和平にする', () => {
    const { state, holdingId, contractId } = makeWorld()
    state.diplomaticPlays[PLAY] = escalatedTaxPlay(state, holdingId, contractId)
    const declared = runWarCreationSystem(ctxOf(state)).state
    const war = theWar(declared)
    declared.wars[war.id] = { ...war, warScore: 1000 }
    const next = runPeaceSettlementSystem(ctxOf(moveContract(declared, holdingId, contractId)))
    expect(theWar(next.state).status).toBe('white_peace')
    expect(next.state.landContracts[contractId]?.terms.taxRateToGrantor).toBe(0.2)
  })
})

describe('奪えなくなった土地をめぐる戦争 (war 6 / titular)', () => {
  function declare(state: WorldState, goal: WarGoal): War {
    return createWar(state, {
      attacker: { kind: 'polity', id: ATT },
      defender: { kind: 'polity', id: DEF },
      warGoals: [goal],
      targetWarScore: 50,
      startedWeek: state.absoluteWeek,
    })
  }

  // DEF が root で持つ土地を ATT が奪おうとしている世界。
  function setup(): { state: WorldState; holdingId: HoldingId; contractId: LandContractId } {
    let s = makeEmptyV016State()
    s = withProvince(s, P_ATT)
    s = withProvince(s, P_DEF)
    s = withHouse(s, H_ATT, { seatProvinceId: P_ATT })
    s = withHouse(s, H_DEF, { seatProvinceId: P_DEF })
    s = withPolity(s, ATT, { rank: 2, capitalProvinceId: P_ATT })
    s = withPolity(s, DEF, { rank: 3, capitalProvinceId: P_DEF })
    s = withPolity(s, THIRD, { rank: 3, capitalProvinceId: P_ATT })
    s = bindProvinceToHouseViaPolity(s, P_ATT, ATT, H_ATT)
    s = bindProvinceToHouseViaPolity(s, P_DEF, DEF, H_DEF)
    const holdingId = s.provinces[P_DEF]!.holdingIds[0]!
    return { state: s, holdingId, contractId: s.landContractIndex.byHolding[holdingId]![0]! }
  }
  const goalOf = (holdingId: HoldingId): WarGoal => ({
    kind: 'transfer_land_contract',
    holdingId,
    fromPolityId: DEF,
    toPolityId: ATT,
    requiredWarScore: 50,
  })

  it('防御側が土地を手放したら、時間切れを待たず白紙和平にする', () => {
    const { state, holdingId, contractId } = setup()
    declare(state, goalOf(holdingId))
    expect(theWar(runPeaceSettlementSystem(ctxOf(state)).state).status).toBe('active')
    const next = runPeaceSettlementSystem(ctxOf(moveContract(state, holdingId, contractId)))
    expect(theWar(next.state).status).toBe('white_peace')
  })

  it('攻撃側が称号だけの国になったら、勝っていても土地を渡さない', () => {
    const { state, holdingId } = setup()
    const war = declare(state, goalOf(holdingId))
    state.wars[war.id] = { ...state.wars[war.id]!, warScore: 1000 }
    state.polities[ATT] = { ...state.polities[ATT]!, territorialStatus: 'titular' }
    expect(
      planLandContractTransfer(state, { holdingId, fromPolityId: DEF, toPolityId: ATT }).ok,
    ).toBe(false)
    const next = runPeaceSettlementSystem(ctxOf(state)).state
    expect(theWar(next).status).toBe('white_peace')
    expect(next.holdingTerminalPolityCache[holdingId]).toBe(DEF)
  })
})

describe('参謀と兵站官 (war 7)', () => {
  function setup(): { state: WorldState; warId: War['id'] } {
    const world = makeWorld()
    const { holdingId } = world
    let { state } = world
    // both は両国の役職を兼ねる人物、solo は防御側だけの人物。
    state = withPerson(state, 'pe-both' as PersonId, { houseId: H_ATT })
    state = withPerson(state, 'pe-solo' as PersonId, { houseId: H_DEF })
    state = withPolityLeader(state, ATT, 'pe-both' as PersonId)
    state = withPolityLeader(state, DEF, 'pe-solo' as PersonId)
    const war = createWar(state, {
      attacker: { kind: 'polity', id: ATT },
      defender: { kind: 'polity', id: DEF },
      warGoals: [
        {
          kind: 'transfer_land_contract',
          holdingId,
          fromPolityId: DEF,
          toPolityId: ATT,
          requiredWarScore: 50,
        },
      ],
      targetWarScore: 50,
      startedWeek: state.absoluteWeek,
    })
    return { state, warId: war.id }
  }

  it('敵軍の総大将は参謀から外され、後任がいなければ空席になる', () => {
    const { state, warId } = setup()
    const war = state.wars[warId]!
    state.wars[warId] = {
      ...war,
      attacker: { ...war.attacker, captainGeneralPersonId: 'pe-both' as PersonId },
      defender: {
        ...war.defender,
        captainGeneralPersonId: 'pe-solo' as PersonId,
        strategistPersonId: 'pe-both' as PersonId,
        quartermasterPersonId: 'pe-both' as PersonId,
      },
    }
    const next = runWarSupplySystem(ctxOf(state)).state.wars[warId]!
    expect(next.defender.strategistPersonId).toBeUndefined()
    expect(next.defender.quartermasterPersonId).toBeUndefined()
  })

  it('同じ人物が両軍の参謀にならない', () => {
    const { state, warId } = setup()
    // 両国の支配家を同じにして、参謀の候補を共有させる。
    state.polities[DEF] = { ...state.polities[DEF]!, ownerHouseId: H_ATT }
    const { regiment: a } = addRegiment(state, ATT)
    const { regiment: d } = addRegiment(state, DEF)
    mobilizeRegimentMut(state, a.id, warId, 'attacker', ATT, 0)
    mobilizeRegimentMut(state, d.id, warId, 'defender', DEF, 0)
    const next = runWarSupplySystem(ctxOf(state)).state.wars[warId]!
    const attackers = [next.attacker.strategistPersonId, next.attacker.quartermasterPersonId]
    const defenders = [next.defender.strategistPersonId, next.defender.quartermasterPersonId]
    expect(attackers.some((id) => id !== undefined)).toBe(true)
    for (const id of attackers) if (id !== undefined) expect(defenders).not.toContain(id)
  })
})

function addRegiment(state: WorldState, owner: PolityId) {
  return createRegimentWithBarracksMut(state, {
    owner: { kind: 'polity', id: owner },
    sourceKind: 'levy',
    troopKind: 'infantry',
    holdingId: state.provinces[P_DEF]!.holdingIds[0]!,
    requiredByPopType: {},
    strength: 100,
    organization: 100,
    morale: 80,
    maxStrength: 100,
    basePower: 100,
    baselineOrganization: 50,
    maxOrganization: 100,
    baselineMorale: 30,
    maxMorale: 100,
    createdWeek: 0,
  })
}

describe('補給イベントの土地名 (war 10)', () => {
  it('徴発と略奪は holding の ID でなく名前を渡す', () => {
    const { state } = makeWorld()
    const holdingId = state.provinces[P_DEF]!.holdingIds[0]!
    const war = createWar(state, {
      attacker: { kind: 'polity', id: ATT },
      defender: { kind: 'polity', id: DEF },
      warGoals: [
        {
          kind: 'transfer_land_contract',
          holdingId,
          fromPolityId: DEF,
          toPolityId: ATT,
          requiredWarScore: 50,
        },
      ],
      targetWarScore: 50,
      startedWeek: state.absoluteWeek,
    })
    const { regiment } = addRegiment(state, ATT)
    mobilizeRegimentMut(state, regiment.id, war.id, 'attacker', ATT, 0)
    const next = runWarSupplySystem(
      ctxOf(state, {
        warSupplyHarshRequisitionPressureThreshold: -1,
        warSupplyHarshRequisitionChanceFactor: 1000,
        warSupplyPlunderPressureThreshold: -1,
        warSupplyPlunderChanceFactor: 1000,
      }),
    )
    const events = next.events.filter((e) =>
      ['SUPPLY_HARSH_REQUISITION', 'SUPPLY_PLUNDER'].includes(e.type),
    )
    expect(new Set(events.map((e) => e.type)).size).toBe(2)
    for (const e of events)
      expect(e.messageParams.holding).toMatchObject({ kind: 'name', key: 'h' })
  })
})

describe('補給不足と徴発先 (v0.70)', () => {
  function warWith(regimentCount: number, side: 'attacker' | 'defender') {
    const { state } = makeWorld()
    const holdingId = state.provinces[P_DEF]!.holdingIds[0]!
    const war = createWar(state, {
      attacker: { kind: 'polity', id: ATT },
      defender: { kind: 'polity', id: DEF },
      warGoals: [
        {
          kind: 'transfer_land_contract',
          holdingId,
          fromPolityId: DEF,
          toPolityId: ATT,
          requiredWarScore: 50,
        },
      ],
      targetWarScore: 50,
      startedWeek: state.absoluteWeek,
    })
    const owner = side === 'attacker' ? ATT : DEF
    for (let i = 0; i < regimentCount; i++) {
      const { regiment } = addRegiment(state, owner)
      mobilizeRegimentMut(state, regiment.id, war.id, side, owner, 0)
    }
    return { state, warId: war.id }
  }

  it('小さな軍は養えるが、大軍は補給不足になる', () => {
    const pressure = (n: number) => {
      const { state, warId } = warWith(n, 'attacker')
      return runWarSupplySystem(ctxOf(state)).state.wars[warId]!.attacker.supplyState!
        .supplyPressure
    }
    expect(pressure(1)).toBe(0)
    expect(pressure(60)).toBeGreaterThan(0)
  })

  it('自国領で戦う側は徴発はしても略奪はしない', () => {
    const { state } = warWith(1, 'defender')
    const next = runWarSupplySystem(
      ctxOf(state, {
        warSupplyHarshRequisitionPressureThreshold: -1,
        warSupplyHarshRequisitionChanceFactor: 1000,
        warSupplyPlunderPressureThreshold: -1,
        warSupplyPlunderChanceFactor: 1000,
      }),
    )
    const types = next.events.map((e) => e.type)
    expect(types).toContain('SUPPLY_HARSH_REQUISITION')
    expect(types).not.toContain('SUPPLY_PLUNDER')
  })
})

describe('分封国の陞爵 (land 2)', () => {
  it('rank 5 でない land_grant 国を違反にしない', () => {
    const { state } = makeWorld()
    state.polities[DEF] = {
      ...state.polities[DEF]!,
      rank: 4,
      origin: {
        kind: 'land_grant',
        grantorPolityId: ATT,
        ownerHouseId: H_DEF,
      } as NonNullable<WorldState['polities'][PolityId]['origin']>,
    }
    const errors: SimError[] = []
    checkLandContractsAndPersons(state, errors)
    expect(errors.filter((e) => e.message.includes('rank 5'))).toEqual([])
  })
})
