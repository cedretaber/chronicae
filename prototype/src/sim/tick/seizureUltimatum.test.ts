import { describe, expect, it } from 'vitest'
import type { WorldState } from '../types/world'
import type { War } from '../types/war'
import type { Polity } from '../types/polity'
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
import { defaultConfig, type SimulationConfig } from '../config/defaultConfig'
import { createTickContext, type TickContext } from './context'
import {
  makeEmptyV016State,
  withProvince,
  withPolity,
  withHouse,
  withHouseLeader,
  withPerson,
  bindProvinceToHouseViaPolity,
} from '../testFixtures'
import { createSeizureProcessMut } from '../mutations/seizureMutations'
import { runSeizureProcessSystem } from './seizureProcessSystem'
import { runDiplomaticPlaySystem, cancelOrphanedPlays } from './diplomaticPlaySystem'
import { runWarCreationSystem } from './warCreationSystem'
import { runPeaceSettlementSystem } from './peaceSettlementSystem'
import { runCleanupTerminalDiplomacy } from './cleanupTerminalDiplomacy'
import { runSeizureContestReconcileSystem } from './seizureContestReconcileSystem'
import { checkSeizureClaim } from './integritySeizureClaimChecks'
import type { SimError } from '../mutations/errors'

// v0.68: 係争化 → 最後通牒 → 屈服 / 断念 / 開戦 → 決着 の通しテスト。
// 軍事力は adminPower だけで決まる (seizureProcessSystem.test.ts と同じ作り)。

const AGG = 'c-agg' as PolityId
const DEF = 'c-def' as PolityId
const AGG_HOUSE = 'h-agg' as HouseId
const DEF_HOUSE = 'h-def' as HouseId
const AGG_LEADER = 'pe-agg' as PersonId
const DEF_LEADER = 'pe-def' as PersonId
const PROVINCE = 'pr-1' as ProvinceId

function setup(aggPower: number, defPower: number, config: Partial<SimulationConfig> = {}) {
  let s = makeEmptyV016State()
  s = withProvince(s, PROVINCE)
  s = withHouse(s, AGG_HOUSE)
  s = withHouse(s, DEF_HOUSE)
  s = withPerson(s, AGG_LEADER, { houseId: AGG_HOUSE })
  s = withPerson(s, DEF_LEADER, { houseId: DEF_HOUSE })
  s = withHouseLeader(s, AGG_HOUSE, AGG_LEADER)
  s = withHouseLeader(s, DEF_HOUSE, DEF_LEADER)
  s = withPolity(s, AGG, {
    capitalProvinceId: PROVINCE,
    adminPower: aggPower,
    ownerHouseId: AGG_HOUSE,
  })
  s = withPolity(s, DEF, { capitalProvinceId: PROVINCE, adminPower: defPower })
  s = bindProvinceToHouseViaPolity(s, PROVINCE, DEF, DEF_HOUSE)
  const holdingId = s.provinces[PROVINCE]!.holdingIds[0] as HoldingId
  const id: SeizureProcessId = createSeizureProcessMut(
    s,
    defaultConfig,
    AGG,
    DEF,
    holdingId,
    'ai-test' as AimId,
    'proj-none' as ProjectId,
    s.absoluteWeek,
  )
  // 次の週に係争化する状態 (押領側が大きく先行し、閾値 80 を超える)
  s.seizureProcesses[id] = {
    ...s.seizureProcesses[id]!,
    aggressorProgress: 80,
    aggressorProgressRate: 5,
    defenderProgressRate: 1,
  }
  const ctx = createTickContext({
    state: s,
    rng: createRng('seizure-ultimatum'),
    config: { ...defaultConfig, personAbilityEffectsEnabled: false, ...config },
  })
  return { ctx: runSeizureProcessSystem(ctx), id, holdingId }
}

const ultimatum = (state: WorldState) =>
  Object.values(state.diplomaticPlays).find((p) => p?.kind === 'seizure_ultimatum')
const seizureWar = (state: WorldState) =>
  Object.values(state.wars).find((w) => w?.warGoals[0]?.kind === 'resolve_seizure')
const grudge = (ctx: TickContext) => ctx.state.persons[DEF_LEADER]?.attitudes[`house:${AGG_HOUSE}`]
const integrityErrors = (state: WorldState) => {
  const errors: SimError[] = []
  checkSeizureClaim(state, errors)
  return errors
}

// 最後通牒が片付く (決着・開戦) まで外交劇を進める
function negotiate(start: TickContext): TickContext {
  let ctx = start
  for (let i = 0; i < 30 && ultimatum(ctx.state)?.status === 'active'; i++) {
    ctx = runDiplomaticPlaySystem(ctx)
  }
  return runWarCreationSystem(ctx)
}

function withWar(ctx: TickContext, patch: Partial<War>): TickContext {
  const war = seizureWar(ctx.state)!
  return {
    ...ctx,
    state: { ...ctx.state, wars: { ...ctx.state.wars, [war.id]: { ...war, ...patch } } },
  }
}

describe('seizure ultimatum', () => {
  it('is issued by the aggressor the moment the seizure is contested', () => {
    const { ctx, id, holdingId } = setup(200, 100)
    const play = ultimatum(ctx.state)
    expect(ctx.state.seizureProcesses[id]).toMatchObject({
      status: 'contested',
      contestingPlayId: play?.id,
    })
    expect(play?.initiator).toEqual({ kind: 'polity', id: AGG })
    expect(play?.target).toEqual({ kind: 'polity', id: DEF })
    expect(play?.issue).toMatchObject({ seizureProcessId: id, holdingId, provinceId: PROVINCE })
    expect(ctx.events.map((e) => e.type)).toEqual(['SEIZURE_CONTESTED', 'DIPLOMATIC_PLAY_STARTED'])
    expect(integrityErrors(ctx.state)).toEqual([])
  })

  it('transfers the land without war when the defender yields (power ratio >= 2.5)', () => {
    const start = setup(260, 100)
    const ctx = runDiplomaticPlaySystem(start.ctx)
    expect(ultimatum(ctx.state)).toMatchObject({
      status: 'settled',
      terminalOutcome: 'demands_met',
    })
    expect(ctx.state.seizureProcesses[start.id]?.status).toBe('succeeded')
    expect(ctx.state.holdingTerminalPolityCache[start.holdingId]).toBe(AGG)
    expect(ctx.events.filter((e) => e.type === 'SEIZURE_SUCCEEDED')).toHaveLength(1)
    const delta = defaultConfig.hostileActAttitudeDeltas.seizure_succeeded
    expect(grudge(ctx)).toEqual({ affection: delta.victimAffection, respect: delta.victimRespect })
  })

  it('gives up when the war looks unwinnable, and the seizure fails with a grace period', () => {
    const start = setup(200, 100, { minAttackerWinChanceToDeclare: 0.9 })
    let ctx = negotiate(start.ctx)
    expect(ultimatum(ctx.state)?.terminalOutcome).toBe('status_quo')
    expect(seizureWar(ctx.state)).toBeUndefined()

    ctx = runSeizureContestReconcileSystem(runCleanupTerminalDiplomacy(ctx))
    expect(ctx.state.seizureProcesses[start.id]?.status).toBe('failed')
    expect(ctx.state.holdingTerminalPolityCache[start.holdingId]).toBe(DEF)
    expect(ctx.state.holdings[start.holdingId]?.landClaimProtectedUntilWeek).toBeGreaterThan(0)
    expect(integrityErrors(ctx.state)).toEqual([])
  })

  it.each([
    ['the defender', DEF],
    ['the aggressor', AGG],
  ])('fails the seizure when %s disappears during the ultimatum', (_, gone) => {
    const start = setup(200, 100)
    const { state } = start.ctx
    let ctx: TickContext = {
      ...start.ctx,
      state: {
        ...state,
        polities: { ...state.polities, [gone]: { ...state.polities[gone]!, active: false } },
      },
    }
    ctx = runCleanupTerminalDiplomacy(cancelOrphanedPlays(ctx))
    ctx = runSeizureContestReconcileSystem(ctx)
    expect(ctx.state.seizureProcesses[start.id]?.status).toBe('failed')
    expect(integrityErrors(ctx.state)).toEqual([])
  })

  it('works for a commonwealth defender without a ruling house', () => {
    const start = setup(260, 100)
    const commonwealth = { ...start.ctx.state.polities[DEF]! }
    delete commonwealth.ownerHouseId
    const ctx = runDiplomaticPlaySystem({
      ...start.ctx,
      state: {
        ...start.ctx.state,
        polities: { ...start.ctx.state.polities, [DEF]: commonwealth },
      },
    })
    expect(ctx.state.seizureProcesses[start.id]?.status).toBe('succeeded')
  })
})

describe('seizures that can no longer take the land', () => {
  const patch = (
    start: ReturnType<typeof setup>,
    id: PolityId,
    p: Partial<Polity>,
  ): TickContext => {
    const s = start.ctx.state
    return {
      ...start.ctx,
      state: { ...s, polities: { ...s.polities, [id]: { ...s.polities[id]!, ...p } } },
    }
  }
  // 残っていれば屈服 (戦力比 2.6) で成立する条件にしておく。
  it.each<[string, PolityId, Partial<Polity>]>([
    ['the aggressor became titular', AGG, { territorialStatus: 'titular' }],
    [
      'the defender is a revolting commonwealth',
      DEF,
      { revoltState: { kind: 'revolting' } as unknown as NonNullable<Polity['revoltState']> },
    ],
    ['both polities came under one house', AGG, { ownerHouseId: DEF_HOUSE }],
  ])('fail without moving the land when %s', (_, polityId, p) => {
    const start = setup(260, 100)
    let ctx = runDiplomaticPlaySystem(patch(start, polityId, p))
    ctx = runSeizureContestReconcileSystem(runCleanupTerminalDiplomacy(ctx))
    expect(ctx.state.seizureProcesses[start.id]?.status).toBe('failed')
    expect(ctx.state.holdingTerminalPolityCache[start.holdingId]).toBe(DEF)
    expect(Object.keys(ctx.state.claims)).toHaveLength(0)
    expect(ctx.state.persons[DEF_LEADER]?.attitudes[`house:${DEF_HOUSE}`]).toBeUndefined()
  })

  it('clears the seizure_threat pressure once settled', () => {
    const start = setup(260, 100)
    expect(Object.keys(start.ctx.state.pressures)).toHaveLength(1)
    const ctx = runDiplomaticPlaySystem(start.ctx)
    expect(Object.keys(ctx.state.pressures)).toHaveLength(0)
    expect(Object.keys(start.ctx.state.pressures)).toHaveLength(1)
  })
})

describe('seizure war', () => {
  function atWar() {
    const start = setup(200, 100)
    const ctx = negotiate(start.ctx)
    return { ...start, ctx }
  }

  it('is declared by the aggressor after the defender refuses', () => {
    const { ctx, id, holdingId } = atWar()
    const war = seizureWar(ctx.state)
    expect(war?.attacker.participants[0]?.actor).toEqual({ kind: 'polity', id: AGG })
    expect(war?.warGoals[0]).toEqual({
      kind: 'resolve_seizure',
      seizureProcessId: id,
      holdingId,
      aggressorPolityId: AGG,
      defenderPolityId: DEF,
      requiredWarScore: 12,
    })
    // 開戦の恨みは奪われる側が抱く
    expect(grudge(ctx)?.affection).toBe(
      defaultConfig.hostileActAttitudeDeltas.war_declared.victimAffection,
    )
    // 外交劇が片付いても、戦争が続く限り係争は続く
    const later = runSeizureContestReconcileSystem(runCleanupTerminalDiplomacy(ctx))
    expect(later.state.seizureProcesses[id]?.status).toBe('contested')
    expect(integrityErrors(later.state)).toEqual([])
  })

  it.each([
    ['attacker victory', { warScore: 12 }, 'attacker_won', 'succeeded', AGG],
    ['defender victory', { warScore: -12 }, 'defender_won', 'failed', DEF],
    ['timeout', { startedWeek: -10000 }, 'white_peace', 'failed', DEF],
  ] as const)('%s decides the seizure', (_, patch, warStatus, status, holder) => {
    const { ctx, id, holdingId } = atWar()
    const before = grudge(ctx)!
    const next = runPeaceSettlementSystem(withWar(ctx, patch))
    expect(seizureWar(next.state)?.status).toBe(warStatus)
    expect(next.state.seizureProcesses[id]?.status).toBe(status)
    expect(next.state.holdingTerminalPolityCache[holdingId]).toBe(holder)
    // 決着時は押領の恨みだけが加わる (war_* との二重計上なし)
    const delta =
      defaultConfig.hostileActAttitudeDeltas[
        status === 'succeeded' ? 'seizure_succeeded' : 'seizure_repelled'
      ]
    expect(grudge(next)!.affection - before.affection).toBe(delta.victimAffection)
  })

  it('ends in white peace when a third party takes the land first', () => {
    const { ctx, id, holdingId } = atWar()
    const next = runPeaceSettlementSystem({
      ...ctx,
      state: {
        ...ctx.state,
        holdingTerminalPolityCache: {
          ...ctx.state.holdingTerminalPolityCache,
          [holdingId]: 'c-third' as PolityId,
        },
      },
    })
    expect(seizureWar(next.state)?.status).toBe('white_peace')
    expect(next.state.seizureProcesses[id]?.status).toBe('failed')
  })
})
