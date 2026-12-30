import { describe, expect, it } from 'vitest'
import type { WorldState } from '../types/world'
import type { TickContext } from './context'
import type { SeizureProcess } from '../types/seizureProcess'
import type { ExecuteSeizureProject } from '../types/project'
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
import { createRng } from '../rng/rng'
import { defaultConfig } from '../config/defaultConfig'
import { ROOT_WORLD, type LandContract } from '../types/landContract'
import {
  makeEmptyV016State,
  withProvince,
  withPolity,
  withHouse,
  withHouseLeader,
  withPerson,
  withAim,
} from '../testFixtures'
import { canSeizureSucceed } from '../selectors/seizureProgressSelectors'
import { runSeizureProcessSystem, evaluateDefenderEscalation } from './seizureProcessSystem'

const AGGRESSOR_ID = 'c-aggressor' as PolityId
const DEFENDER_ID = 'c-defender' as PolityId
const PROJECT_ID = 'proj-seizure-1' as ProjectId
const SEIZURE_ID = 'sz-0' as SeizureProcessId
const AIM_ID = 'ai-test' as AimId

function withExecuteSeizureProject(state: WorldState, holdingId: HoldingId): WorldState {
  const project: ExecuteSeizureProject = {
    id: PROJECT_ID,
    owner: { kind: 'polity', id: AGGRESSOR_ID },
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
    defenderPolityId: DEFENDER_ID,
  }
  return { ...state, projects: { ...state.projects, [PROJECT_ID]: project } }
}

function makeSeizureProcess(
  holdingId: HoldingId,
  overrides: Partial<SeizureProcess> = {},
): SeizureProcess {
  return {
    id: SEIZURE_ID,
    holdingId,
    aggressorPolityId: AGGRESSOR_ID,
    defenderPolityId: DEFENDER_ID,
    status: 'active',
    aggressorProgress: 0,
    defenderProgress: 0,
    aggressorProgressRate: 10,
    defenderProgressRate: 5,
    startedWeek: 0,
    deadlineWeek: 1000,
    aggressorProjectId: PROJECT_ID,
    aimId: AIM_ID,
    ...overrides,
  }
}

function withSeizureProcess(state: WorldState, process: SeizureProcess): WorldState {
  return {
    ...state,
    seizureProcesses: { ...state.seizureProcesses, [process.id]: process },
    seizureProcessIndex: {
      byHolding: {
        ...state.seizureProcessIndex.byHolding,
        [process.holdingId as string]: process.id,
      },
      byAggressor: {
        ...state.seizureProcessIndex.byAggressor,
        [process.aggressorPolityId as string]: [process.id],
      },
      byDefender: {
        ...state.seizureProcessIndex.byDefender,
        [process.defenderPolityId as string]: [process.id],
      },
    },
  }
}

// adminPower の差だけで軍事力を制御する (houses は空なので house 由来の寄与は 0)。
// power = adminPower * polityAdminMilitaryFactor (0.3) — rank 2 の institutionalPowerFloorByRank は 0。
function buildBase(
  aggressorAdminPower: number,
  defenderAdminPower: number,
): { state: WorldState; holdingId: HoldingId } {
  let s = makeEmptyV016State()
  const provinceId = 'pr-1' as ProvinceId
  s = withProvince(s, provinceId)
  s = withPolity(s, AGGRESSOR_ID, {
    rank: 2,
    capitalProvinceId: provinceId,
    adminPower: aggressorAdminPower,
  })
  s = withPolity(s, DEFENDER_ID, {
    rank: 2,
    capitalProvinceId: provinceId,
    adminPower: defenderAdminPower,
  })
  const holdingId = s.provinces[provinceId]?.holdingIds[0] as HoldingId
  // 土地は防御側が直接持つ (統治家は付けない)
  s = createRootContract(s, provinceId, holdingId)
  s = withExecuteSeizureProject(s, holdingId)
  return { state: s, holdingId }
}

function createRootContract(
  state: WorldState,
  provinceId: ProvinceId,
  holdingId: HoldingId,
): WorldState {
  const id = 'lc-test' as LandContract['id']
  return {
    ...state,
    landContracts: {
      ...state.landContracts,
      [id]: {
        id,
        provinceId,
        holdingId,
        rootAuthorityId: ROOT_WORLD,
        granteePolityId: DEFENDER_ID,
        terms: { taxRateToGrantor: 0 },
      },
    },
    landContractIndex: {
      ...state.landContractIndex,
      byHolding: { ...state.landContractIndex.byHolding, [holdingId]: [id] },
      byGranteePolity: { ...state.landContractIndex.byGranteePolity, [DEFENDER_ID]: [id] },
    },
    holdingTerminalPolityCache: { ...state.holdingTerminalPolityCache, [holdingId]: DEFENDER_ID },
  }
}

function makeCtx(state: WorldState): TickContext {
  return {
    state,
    rng: createRng('seizure-process-test'),
    config: defaultConfig,
    events: [],
    nextEventIndex: 0,
    deathsThisTick: [],
    deathRolesThisTick: {},
    nextPersonIndex: 0,
    nextHouseIndex: 0,
    nextPolityIndex: 0,
  }
}

describe('runSeizureProcessSystem', () => {
  it('adds aggressorProgressRate/defenderProgressRate to both sides each week', () => {
    // roughly equal power, task outlook 'winning' (defender rate not below 80% of aggressor rate)
    // so no escalation/success should trigger this week.
    const { state, holdingId } = buildBase(100, 100)
    const process = makeSeizureProcess(holdingId, {
      aggressorProgress: 0,
      defenderProgress: 0,
      aggressorProgressRate: 5,
      defenderProgressRate: 5,
    })
    const ctx = makeCtx({ ...withSeizureProcess(state, process), absoluteWeek: 10 })

    const result = runSeizureProcessSystem(ctx)

    const updated = result.state.seizureProcesses[SEIZURE_ID]
    expect(updated?.status).toBe('active')
    expect(updated?.aggressorProgress).toBe(5)
    expect(updated?.defenderProgress).toBe(5)
  })

  it('resolves success once effectiveProgress >= 100 when the defender capitulates', () => {
    // Aggressor overwhelmingly stronger than defender (> seizureCapitulationPowerRatio) -> capitulation.
    const { state, holdingId } = buildBase(1000, 10)
    const process = makeSeizureProcess(holdingId, {
      aggressorProgress: 95,
      defenderProgress: 0,
      aggressorProgressRate: 10,
      defenderProgressRate: 0,
    })
    const ctx = makeCtx({ ...withSeizureProcess(state, process), absoluteWeek: 10 })

    const result = runSeizureProcessSystem(ctx)

    const updated = result.state.seizureProcesses[SEIZURE_ID]
    expect(updated?.status).toBe('succeeded')
  })

  it('resolves failure once deadlineWeek is reached, without updating progress', () => {
    const { state, holdingId } = buildBase(100, 100)
    const process = makeSeizureProcess(holdingId, {
      aggressorProgress: 20,
      defenderProgress: 50,
      deadlineWeek: 100,
    })
    const ctx = makeCtx({ ...withSeizureProcess(state, process), absoluteWeek: 100 })

    const result = runSeizureProcessSystem(ctx)

    const updated = result.state.seizureProcesses[SEIZURE_ID]
    expect(updated?.status).toBe('failed')
    // progress untouched: deadline check happens before the weekly rate is applied
    expect(updated?.aggressorProgress).toBe(20)
    expect(updated?.defenderProgress).toBe(50)
  })

  it('skips progress update for contested SeizureProcesses', () => {
    const { state, holdingId } = buildBase(100, 100)
    const process = makeSeizureProcess(holdingId, {
      status: 'contested',
      aggressorProgress: 10,
      defenderProgress: 10,
    })
    const ctx = makeCtx({ ...withSeizureProcess(state, process), absoluteWeek: 50 })

    const result = runSeizureProcessSystem(ctx)

    // progress should NOT have changed (contested skips progress update)
    expect(result).toBe(ctx)
    const updated = result.state.seizureProcesses[SEIZURE_ID]
    expect(updated).toEqual(process)
  })

  it('ignores the deadline once contested (the ultimatum or war decides)', () => {
    const { state, holdingId } = buildBase(100, 100)
    const process = makeSeizureProcess(holdingId, { status: 'contested', deadlineWeek: 5 })
    const ctx = makeCtx({ ...withSeizureProcess(state, process), absoluteWeek: 50 })

    expect(runSeizureProcessSystem(ctx)).toBe(ctx)
  })

  it('fails without a claim when the land can no longer be transferred', () => {
    const { state, holdingId } = buildBase(1000, 10)
    const process = makeSeizureProcess(holdingId, { aggressorProgress: 95 })
    const base = withSeizureProcess(state, process)
    const ctx = makeCtx({
      ...base,
      holdingTerminalPolityCache: {
        ...base.holdingTerminalPolityCache,
        [holdingId]: 'c-third' as PolityId,
      },
      absoluteWeek: 10,
    })

    const result = runSeizureProcessSystem(ctx)

    expect(result.state.seizureProcesses[SEIZURE_ID]?.status).toBe('failed')
    expect(result.events.map((e) => e.type)).toEqual(['SEIZURE_FAILED'])
    expect(Object.keys(result.state.claims)).toHaveLength(0)
  })

  it('escalates via the auto-escalation threshold when losing but war is not winnable', () => {
    // aggressor clearly stronger but below the capitulation ratio: warWinnable=false, capitulation=false.
    const { state, holdingId } = buildBase(200, 100)
    const process = makeSeizureProcess(holdingId, {
      aggressorProgress: 70,
      defenderProgress: 0,
      aggressorProgressRate: 15,
      defenderProgressRate: 1, // < 15 * 0.8 -> losing
    })
    const ctx = makeCtx({ ...withSeizureProcess(state, process), absoluteWeek: 10 })

    const result = runSeizureProcessSystem(ctx)

    const updated = result.state.seizureProcesses[SEIZURE_ID]
    // effectiveProgress = (70+15) - (0+1) = 84 -> >= seizureAutoEscalationThreshold (80), < 100
    expect(updated?.status).toBe('contested')

    const pressures = Object.values(result.state.pressures)
    expect(pressures.length).toBe(1)
    const pressure = pressures[0]
    expect(pressure?.kind).toBe('seizure_threat')
    expect(pressure?.source).toEqual({ kind: 'polity', id: AGGRESSOR_ID })
    expect(pressure?.target).toEqual({ kind: 'polity', id: DEFENDER_ID })
    expect(pressure?.relatedObligation).toEqual({ kind: 'seizure_process', id: SEIZURE_ID })
  })

  it('does not escalate when the defender capitulates, even while losing the task contest', () => {
    const { state, holdingId } = buildBase(1000, 10)
    const process = makeSeizureProcess(holdingId, {
      aggressorProgress: 50,
      defenderProgress: 0,
      aggressorProgressRate: 10,
      defenderProgressRate: 1, // < 10 * 0.8 -> losing
    })
    const ctx = makeCtx({ ...withSeizureProcess(state, process), absoluteWeek: 10 })

    const result = runSeizureProcessSystem(ctx)

    const updated = result.state.seizureProcesses[SEIZURE_ID]
    // effectiveProgress = (50+10) - (0+1) = 59 -> below 100, capitulation suppresses escalation
    expect(updated?.status).toBe('active')
    expect(updated?.aggressorProgress).toBe(60)
    expect(updated?.defenderProgress).toBe(1)
    expect(Object.values(result.state.pressures).length).toBe(0)
  })
})

const AGG_HOUSE = 'h-agg' as HouseId
const DEF_HOUSE = 'h-def' as HouseId
const AGG_LEADER = 'pe-agg' as PersonId
const DEF_LEADER = 'pe-def' as PersonId

// buildBase の state に統治家と当主を接ぎ足す (polity へ ownerHouseId を上書き)
function withRulingHouses(state: WorldState): WorldState {
  let s = state
  s = withHouse(s, AGG_HOUSE)
  s = withHouse(s, DEF_HOUSE)
  s = withPerson(s, AGG_LEADER, { houseId: AGG_HOUSE })
  s = withPerson(s, DEF_LEADER, { houseId: DEF_HOUSE })
  s = withHouseLeader(s, AGG_HOUSE, AGG_LEADER)
  s = withHouseLeader(s, DEF_HOUSE, DEF_LEADER)
  s = withPolity(s, AGGRESSOR_ID, { ...s.polities[AGGRESSOR_ID]!, ownerHouseId: AGG_HOUSE })
  s = withPolity(s, DEFENDER_ID, { ...s.polities[DEFENDER_ID]!, ownerHouseId: DEF_HOUSE })
  return s
}

describe('runSeizureProcessSystem hostile-act writeback', () => {
  it('writes seizure_succeeded grudge to defender ruling house on success', () => {
    const { state, holdingId } = buildBase(1000, 10)
    const process = makeSeizureProcess(holdingId, {
      aggressorProgress: 95,
      defenderProgress: 0,
      aggressorProgressRate: 10,
      defenderProgressRate: 0,
    })
    const ctx = makeCtx({
      ...withRulingHouses(withSeizureProcess(state, process)),
      absoluteWeek: 10,
    })

    const result = runSeizureProcessSystem(ctx)

    const att = result.state.persons[DEF_LEADER]?.attitudes[`house:${AGG_HOUSE}`]
    expect(att).toEqual({
      affection: defaultConfig.hostileActAttitudeDeltas.seizure_succeeded.victimAffection,
      respect: defaultConfig.hostileActAttitudeDeltas.seizure_succeeded.victimRespect,
    })
  })

  it('writes seizure_repelled on deadline failure (deltas to both sides)', () => {
    const { state, holdingId } = buildBase(100, 100)
    const process = makeSeizureProcess(holdingId, { deadlineWeek: 100 })
    const ctx = makeCtx({
      ...withRulingHouses(withSeizureProcess(state, process)),
      absoluteWeek: 100,
    })

    const result = runSeizureProcessSystem(ctx)

    // 守り切った defender → aggressor: 侮り (respect -10)
    expect(result.state.persons[DEF_LEADER]?.attitudes[`house:${AGG_HOUSE}`]).toEqual({
      affection: defaultConfig.hostileActAttitudeDeltas.seizure_repelled.victimAffection,
      respect: defaultConfig.hostileActAttitudeDeltas.seizure_repelled.victimRespect,
    })
    // aggressor → defender: 見直す (respect +10)
    expect(result.state.persons[AGG_LEADER]?.attitudes[`house:${DEF_HOUSE}`]).toEqual({
      affection: 0,
      respect: defaultConfig.hostileActAttitudeDeltas.seizure_repelled.aggressorRespect,
    })
  })
})

describe('evaluateDefenderEscalation attitude modifiers', () => {
  // defender 当主に attitude を持たせるヘルパー (Task 4 の withRulingHouses を流用し、
  // DEF_LEADER の attitudes を上書きする)
  function withDefenderLeaderAttitude(
    state: WorldState,
    attitude: { affection: number; respect: number },
  ): WorldState {
    const leader = state.persons[DEF_LEADER]!
    return {
      ...state,
      persons: {
        ...state.persons,
        [DEF_LEADER]: {
          ...leader,
          attitudes: { ...leader.attitudes, [`house:${AGG_HOUSE}`]: attitude },
        },
      },
    }
  }

  it('a deep grudge loosens the warWinnable odds (fights at worse odds)', () => {
    // 軍事力比: defenderPower = aggressorPower * 0.7
    //   → 通常 (factor 0.8): 0.7 > 0.8 は false = warWinnable false
    //   → 恨み (factor 0.65): 0.7 > 0.65 は true = warWinnable true
    const { state, holdingId } = buildBase(100, 70)
    const process = makeSeizureProcess(holdingId)
    const base = withRulingHouses(withSeizureProcess(state, process))

    const neutral = evaluateDefenderEscalation(base, defaultConfig, process)
    expect(neutral.warWinnable).toBe(false)

    const grudged = withDefenderLeaderAttitude(base, { affection: -50, respect: 0 })
    const withGrudge = evaluateDefenderEscalation(grudged, defaultConfig, process)
    expect(withGrudge.warWinnable).toBe(true)
  })

  it('strong fear lowers the capitulation threshold (capitulates sooner)', () => {
    // 軍事力比: aggressorPower = defenderPower * 2.5
    //   → 通常 (ratio 3.0): 2.5 > 3.0 は false = capitulation false
    //   → 畏怖 (ratio 3.0*0.67≈2.0): 2.5 > 2.0 は true = capitulation true
    const { state, holdingId } = buildBase(250, 100)
    const process = makeSeizureProcess(holdingId)
    const base = withRulingHouses(withSeizureProcess(state, process))

    const neutral = evaluateDefenderEscalation(base, defaultConfig, process)
    expect(neutral.capitulation).toBe(false)

    const feared = withDefenderLeaderAttitude(base, { affection: 0, respect: 60 })
    const withFear = evaluateDefenderEscalation(feared, defaultConfig, process)
    expect(withFear.capitulation).toBe(true)
  })
})

describe('v0.69: 押領の成立と目標', () => {
  function run(overrides: Partial<SeizureProcess>, aggressorPower: number) {
    const { state, holdingId } = buildBase(aggressorPower, 10)
    const s = withAim(
      withSeizureProcess(state, makeSeizureProcess(holdingId, overrides)),
      AIM_ID,
      { kind: 'polity', id: AGGRESSOR_ID },
      'seize_holding',
      { targetProgress: 100, target: { kind: 'holding', id: holdingId } },
    )
    return { before: s, holdingId, next: runSeizureProcessSystem(makeCtx(s)) }
  }

  it('土地を奪えた時点で目標が達成になる', () => {
    const { before, next } = run({ aggressorProgress: 200, deadlineWeek: 1e6 }, 1000)
    expect(next.state.seizureProcesses[SEIZURE_ID]?.status).toBe('succeeded')
    expect(next.state.aims[AIM_ID]).toMatchObject({ status: 'succeeded', progress: 100 })
    expect(next.events.map((e) => e.type)).toContain('AIM_SUCCEEDED')
    expect(before.aims[AIM_ID]?.status).toBe('active')
  })

  it('期限切れでは目標は達成にならず、土地に保護期間が付く', () => {
    const { next, holdingId } = run({ deadlineWeek: 0 }, 1000)
    expect(next.state.seizureProcesses[SEIZURE_ID]?.status).toBe('failed')
    expect(next.state.aims[AIM_ID]).toMatchObject({ status: 'active', progress: 0 })
    expect(next.state.holdings[holdingId]?.landClaimProtectedUntilWeek).toBeGreaterThan(
      next.state.absoluteWeek,
    )
  })

  it('期限内に奪いきれる見込みは戦力差で決まる', () => {
    const outlook = (power: number) => {
      const { state, holdingId } = buildBase(power, 10)
      return canSeizureSucceed(state, defaultConfig, {
        holdingId,
        aggressorPolityId: AGGRESSOR_ID,
        defenderPolityId: DEFENDER_ID,
      })
    }
    expect(outlook(10)).toBe(false)
    expect(outlook(100)).toBe(true)
  })
})
