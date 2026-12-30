import { describe, expect, it } from 'vitest'
import { defaultConfig, type SimulationConfig } from '../config/defaultConfig'
import { createRng } from '../rng/rng'
import {
  makeEmptyV016State,
  bindProvinceToHouseViaPolity,
  withAim,
  withHolding,
  withHouse,
  withHouseLeader,
  withPerson,
  withPolity,
  withPolityLeader,
  bindProvinceToPolity,
  withProvince,
} from '../testFixtures'
import {
  addProjectToIndexMut,
  reassignProjectsOfDeadSupervisor,
} from '../mutations/projectMutations'
import { createCrisisMut, setCrisisResponseProjectMut } from '../mutations/crisisMutations'
import { createRealEstateSeizureMut } from '../mutations/realEstateSeizureMutations'
import { createPressureMut } from '../mutations/pressureMutations'
import { getClaimableHoldingOwner } from '../selectors/landClaimSelectors'
import type {
  AimId,
  HoldingId,
  HouseId,
  LandContractId,
  PersonId,
  PolityId,
  ProjectId,
  ProvinceId,
  RealEstateAssetId,
  TaskId,
} from '../types/ids'
import type { Aim } from '../types/goal'
import type { LandContract } from '../types/landContract'
import type { Project } from '../types/project'
import type { WorldState } from '../types/world'
import { createTickContext, type TickContext } from './context'
import { runAimMaintenanceSystem } from './aimMaintenanceSystem'
import { runCrisisSystem } from './crisisSystem'
import { runPersonAimMaintenanceSystem } from './personAimMaintenanceSystem'
import { runPressureSystem } from './pressureSystem'
import { runProjectMaintenanceSystem } from './projectMaintenanceSystem'
import { runProjectOutcomeSystem } from './projectOutcomeSystem'
import { runProjectStageSystem } from './projectStageSystem'
import { handlePrepareProjectCompletionMut } from './taskProjectCompletion'
import { runSellLandProjectGenerationSystem } from './sellLandProjectGenerationSystem'
import { runTaskSystem } from './taskSystem'
import { tick } from './tick'

// v0.69 コード監査で見つかった Project / 目標のライフサイクル不具合の回帰テスト。

const PROVINCE = 'pr-1' as ProvinceId
const LORD = 'c-lord' as PolityId
const VASSAL = 'c-vassal' as PolityId
const LORD_HOUSE = 'h-lord' as HouseId
const VASSAL_HOUSE = 'h-vassal' as HouseId
const LORD_LEADER = 'pe-lord' as PersonId
const VASSAL_LEADER = 'pe-vassal' as PersonId
const HOLDING_A = 'hl-0' as HoldingId
const HOLDING_B = 'hl-1' as HoldingId
const PROJECT = 'proj-1' as ProjectId
const AIM = 'ai-1' as AimId
const WEEK = 480

function lc(id: string, holdingId: HoldingId, grantee: PolityId, over: Partial<LandContract>) {
  return {
    id: id as LandContractId,
    provinceId: PROVINCE,
    holdingId,
    granteePolityId: grantee,
    terms: { taxRateToGrantor: 0 },
    ...over,
  } satisfies LandContract
}

// LORD (rank 1) が 2 つの holding を VASSAL (rank 2) に授けている世界。
function buildWorld(rateA = 0.4, rateB = 0.4): WorldState {
  let s = makeEmptyV016State()
  s = withProvince(s, PROVINCE)
  s = withHolding(s, HOLDING_B, PROVINCE)
  for (const [house, leader] of [
    [LORD_HOUSE, LORD_LEADER],
    [VASSAL_HOUSE, VASSAL_LEADER],
  ] as const) {
    s = withHouse(s, house, { seatProvinceId: PROVINCE })
    s = withPerson(s, leader, { houseId: house, age: 35 })
  }
  s = withPolity(s, LORD, { rank: 1, ownerHouseId: LORD_HOUSE, capitalProvinceId: PROVINCE })
  s = withPolity(s, VASSAL, { rank: 2, ownerHouseId: VASSAL_HOUSE, capitalProvinceId: PROVINCE })
  s = withPolityLeader(s, LORD, LORD_LEADER)
  s = withPolityLeader(s, VASSAL, VASSAL_LEADER)
  const root = 'root:world' as LandContract['rootAuthorityId'] & string
  const contracts = [
    lc('lc-a0', HOLDING_A, LORD, { rootAuthorityId: root }),
    lc('lc-a1', HOLDING_A, VASSAL, {
      parentContractId: 'lc-a0' as LandContractId,
      terms: { taxRateToGrantor: rateA },
    }),
    lc('lc-b0', HOLDING_B, LORD, { rootAuthorityId: root }),
    lc('lc-b1', HOLDING_B, VASSAL, {
      parentContractId: 'lc-b0' as LandContractId,
      terms: { taxRateToGrantor: rateB },
    }),
  ]
  return {
    ...s,
    absoluteWeek: WEEK,
    currentYear: 10,
    currentWeekOfYear: 1,
    landContracts: Object.fromEntries(contracts.map((c) => [c.id, c])),
    landContractIndex: {
      byHolding: {
        [HOLDING_A]: ['lc-a0', 'lc-a1'] as LandContractId[],
        [HOLDING_B]: ['lc-b0', 'lc-b1'] as LandContractId[],
      },
      byGranteePolity: {
        [LORD]: ['lc-a0', 'lc-b0'] as LandContractId[],
        [VASSAL]: ['lc-a1', 'lc-b1'] as LandContractId[],
      },
      byParent: {
        ['lc-a0' as LandContractId]: 'lc-a1' as LandContractId,
        ['lc-b0' as LandContractId]: 'lc-b1' as LandContractId,
      },
    },
    holdingTerminalPolityCache: { [HOLDING_A]: VASSAL, [HOLDING_B]: VASSAL },
  }
}

function project(fields: Record<string, unknown>): Project {
  return {
    id: PROJECT,
    owner: { kind: 'polity', id: VASSAL },
    origin: { kind: 'system', reasonKey: 'test' },
    creatorPersonId: VASSAL_LEADER,
    supervisorPersonId: VASSAL_LEADER,
    status: 'active',
    progress: 0,
    targetProgress: 100,
    currentStageKey: 'execute_project',
    createdWeek: 0,
    deadlineWeek: WEEK + 100,
    reasonIds: [],
    ...fields,
  } as unknown as Project
}

function withProject(state: WorldState, p: Project): WorldState {
  const ws = { ...state, projects: { ...state.projects, [p.id]: p } }
  addProjectToIndexMut(ws, p)
  return ws
}

function ctxOf(state: WorldState, config: Partial<SimulationConfig> = {}): TickContext {
  return createTickContext({
    state,
    rng: createRng('project-audit'),
    config: { ...defaultConfig, ...config },
  })
}

const keys = (ctx: TickContext) => ctx.events.map((e) => e.messageKey)

describe('期限切れ (goals 1)', () => {
  const diplomatic = {
    kind: 'improve_contract_terms',
    counterpartyPolityId: LORD,
    preparation: 0,
    leverage: 0,
    commitment: 0,
    deadlineWeek: WEEK - 1,
  }
  it.each([
    ['improve_contract_terms の準備段階', { ...diplomatic, currentStageKey: 'prepare_argument' }],
    [
      'improve_contract_terms の外交開始段階',
      { ...diplomatic, currentStageKey: 'open_diplomatic_play' },
    ],
    [
      'enforce_obligation の準備段階',
      {
        kind: 'enforce_obligation',
        target: { kind: 'real_estate_seizure', id: 'x' },
        currentStageKey: 'prepare_argument',
        deadlineWeek: WEEK - 1,
      },
    ],
  ])('%s でも期限を過ぎたら失敗する', (_name, fields) => {
    const next = runProjectMaintenanceSystem(ctxOf(withProject(buildWorld(), project(fields))))
    expect(next.state.projects[PROJECT]).toMatchObject({
      status: 'failed',
      terminalReason: 'deadline_expired',
    })
  })

  it('国庫の回復を待つ段階は期限後も待てる', () => {
    const p = project({
      kind: 'develop_holding',
      holdingId: HOLDING_A,
      currentStageKey: 'secure_budget',
      deadlineWeek: WEEK - 1,
      budget: { required: 10, allocated: 0, remaining: 0, spent: 0, source: { kind: 'owner' } },
    })
    const next = runProjectMaintenanceSystem(ctxOf(withProject(buildWorld(), p)))
    expect(next.state.projects[PROJECT]?.status).toBe('active')
  })
})

describe('契約改定の対象 (goals 2-4)', () => {
  function prepare(state: WorldState, owner: PolityId, kind: Aim['kind'], holdingId: HoldingId) {
    const ws = withAim({ ...state, projects: {} }, AIM, { kind: 'polity', id: owner }, kind, {
      target: { kind: 'holding', id: holdingId },
      targetProgress: 100,
      deadlineWeek: WEEK + 400,
    })
    handlePrepareProjectCompletionMut(
      ws,
      defaultConfig,
      ws.aims[AIM]!,
      owner === LORD ? LORD_LEADER : VASSAL_LEADER,
      WEEK,
      () => {},
      'success',
    )
    return Object.values(ws.projects)[0]
  }

  it('目標が狙った holding の契約を選ぶ', () => {
    expect(prepare(buildWorld(), VASSAL, 'improve_owned_contract_terms', HOLDING_B)).toMatchObject({
      landContractId: 'lc-b1',
      holdingId: HOLDING_B,
      counterpartyPolityId: LORD,
    })
    expect(prepare(buildWorld(), LORD, 'demand_tax_increase_from_vassal', HOLDING_B)).toMatchObject(
      { landContractId: 'lc-b1', holdingId: HOLDING_B, counterpartyPolityId: VASSAL },
    )
  })

  it('税率が上限に達した臣下の契約を、解除の目標から起案できる', () => {
    const max = defaultConfig.taxRevisionMaxRateForIncrease
    const s = buildWorld(max, max)
    expect(prepare(s, LORD, 'eliminate_vassal_contract', HOLDING_B)).toMatchObject({
      landContractId: 'lc-b1',
    })
    expect(prepare(s, LORD, 'demand_tax_increase_from_vassal', HOLDING_B)).toBeUndefined()
  })

  const demand = (fields: Record<string, unknown>) =>
    project({
      kind: 'demand_tax_increase',
      owner: { kind: 'polity', id: LORD },
      creatorPersonId: LORD_LEADER,
      supervisorPersonId: LORD_LEADER,
      holdingId: HOLDING_A,
      landContractId: 'lc-b1',
      counterpartyPolityId: VASSAL,
      preparation: 0,
      leverage: 0,
      commitment: 0,
      currentStageKey: 'open_diplomatic_play',
      ...fields,
    })

  it('外交劇は project.landContractId の契約を争点にし、前 tick の offer を書き換えない', () => {
    // 軍事力の見込みで弾かれないよう、宗主を圧倒的に強くする
    let s = buildWorld()
    s = withPolity(s, LORD, { ...s.polities[LORD]!, adminPower: 1000, treasury: 0 })
    s = withProject(s, demand({}))
    const next = runProjectStageSystem(ctxOf(s))
    const play = Object.values(next.state.diplomaticPlays)[0]
    expect(play?.issue).toMatchObject({ landContractId: 'lc-b1', holdingId: HOLDING_B })
    expect(Object.keys(next.state.diplomaticOffers)).toHaveLength(1)
    expect(Object.keys(s.diplomaticOffers)).toHaveLength(0)
  })

  it.each([
    ['契約が消えた', { landContractId: 'lc-gone' }],
    ['当事者でない契約', { landContractId: 'lc-b0' }],
  ])('%s なら再試行せず即座に失敗する', (_name, fields) => {
    const next = runProjectStageSystem(ctxOf(withProject(buildWorld(), demand(fields))))
    expect(next.state.projects[PROJECT]).toMatchObject({
      status: 'failed',
      terminalReason: 'target_unavailable',
    })
    expect(keys(next)).toContain('project.failed.target_unavailable')
  })
})

describe('完了できない Project (goals 10, 12)', () => {
  const patronize = (id: string, cost: number) =>
    project({
      id: id,
      kind: 'patronize_artist',
      owner: { kind: 'house', id: VASSAL_HOUSE },
      houseId: VASSAL_HOUSE,
      budget: cost,
      spentBudget: 0,
      currentStageKey: 'arrange_patronage',
      progress: 100,
    })
  const cost = defaultConfig.patronizeArtistCost

  it('費用を払えなければ完了ではなく失敗になる', () => {
    let s = buildWorld()
    s = withHouse(s, VASSAL_HOUSE, { ...s.houses[VASSAL_HOUSE]!, wealth: cost * 1.5 })
    s = withProject(s, patronize('proj-1', cost))
    s = withProject(s, patronize('proj-2', cost))
    const next = runProjectMaintenanceSystem(ctxOf(s))
    // 1 件ぶんの資産しかない: 先の Project だけが完了する
    expect(next.state.projects['proj-1' as ProjectId]?.status).toBe('completed')
    expect(next.state.projects['proj-2' as ProjectId]).toMatchObject({
      status: 'failed',
      terminalReason: 'budget_exhausted',
    })
  })

  const acquire = (fields: Record<string, unknown>) =>
    project({
      kind: 'acquire_real_estate',
      owner: { kind: 'house', id: VASSAL_HOUSE },
      holdingId: HOLDING_A,
      targetRealEstateAssetId: 'ra-gone',
      salePrice: 100,
      budget: {
        required: 100,
        allocated: 100,
        remaining: 0,
        spent: 100,
        source: { kind: 'owner' },
      },
      ...fields,
    })

  it('取得対象の不動産が失われていたら失敗になる', () => {
    const next = runProjectMaintenanceSystem(
      ctxOf(withProject(buildWorld(), acquire({ progress: 100 }))),
    )
    expect(next.state.projects[PROJECT]).toMatchObject({
      status: 'failed',
      terminalReason: 'target_unavailable',
    })
  })

  it('取得の失敗では、売り手に渡っていない代金の全額が戻る', () => {
    const s = withProject(
      buildWorld(),
      acquire({ status: 'failed', terminalReason: 'deadline_expired' }),
    )
    const before = s.persons[VASSAL_LEADER]!.wealth
    const next = runProjectOutcomeSystem(ctxOf(s))
    expect(next.state.persons[VASSAL_LEADER]!.wealth).toBe(before + 100)
  })
})

describe('監督者の死亡 (goals 11)', () => {
  const DEAD = 'pe-dead' as PersonId
  const base = () => withPerson(buildWorld(), DEAD, { houseId: VASSAL_HOUSE, alive: false })
  const orphaned = () =>
    withProject(
      base(),
      project({
        kind: 'develop_holding',
        holdingId: HOLDING_A,
        supervisorPersonId: DEAD,
        currentStageKey: 'secure_budget',
        budget: { required: 10, allocated: 0, remaining: 0, spent: 0, source: { kind: 'owner' } },
      }),
    )

  it('他に候補がいなければ creator が引き継ぐ', () => {
    expect(runProjectMaintenanceSystem(ctxOf(orphaned())).state.projects[PROJECT]).toMatchObject({
      status: 'active',
      supervisorPersonId: VASSAL_LEADER,
    })
    expect(
      reassignProjectsOfDeadSupervisor(ctxOf(orphaned()), DEAD).state.projects[PROJECT],
    ).toMatchObject({ status: 'active', supervisorPersonId: VASSAL_LEADER })
  })

  it('運動の推薦対象が死亡したら中止する', () => {
    const s = withProject(
      base(),
      project({
        kind: 'movement_campaign',
        owner: { kind: 'house', id: VASSAL_HOUSE },
        targetPolityId: VASSAL,
        sponsoredPersonId: DEAD,
        supervisorPersonId: DEAD,
        budget: 1,
        spentBudget: 0,
      }),
    )
    const next = runProjectMaintenanceSystem(ctxOf(s))
    expect(next.state.projects[PROJECT]).toMatchObject({
      status: 'cancelled',
      terminalReason: 'beneficiary_dead',
    })
    expect(keys(next)).toContain('project.cancelled.beneficiary_dead')
  })
})

describe('請願の却下 (goals 13)', () => {
  it('監督者不在ではなく却下として記録する', () => {
    const s = withProject(
      buildWorld(),
      project({
        kind: 'request_rank_promotion',
        targetPolityId: VASSAL,
        targetRank: 1,
        currentStageKey: 'finalize_promotion',
      }),
    )
    const failed = keys(runProjectStageSystem(ctxOf(s))).filter((k) =>
      k.startsWith('project.failed'),
    )
    expect(failed).toEqual(['project.failed.petition_refused'])
  })
})

describe('危機対処の再起案 (goals 7)', () => {
  it('対処 Project が失敗していたら新しい Project を起こす', () => {
    const s = buildWorld()
    const { id: crisisId } = createCrisisMut(s, {
      kind: 'plague',
      holdingId: HOLDING_A,
      severity: 50,
      createdWeek: WEEK,
      deadlineWeek: WEEK + 40,
      status: 'active',
      reasonIds: [],
    })
    const failed = project({
      kind: 'handle_crisis',
      crisisId,
      holdingId: HOLDING_A,
      status: 'failed',
      terminalReason: 'budget_exhausted',
      currentStageKey: 'mitigate',
      budget: { required: 1, allocated: 0, remaining: 0, spent: 0, source: { kind: 'owner' } },
    })
    s.projects[PROJECT] = failed
    addProjectToIndexMut(s, failed)
    setCrisisResponseProjectMut(s, crisisId, PROJECT)
    s.nextProjectId = 50
    const next = runCrisisSystem(ctxOf(s))
    const responseId = next.state.crises[crisisId]?.responseProjectId
    expect(responseId).not.toBe(PROJECT)
    expect(next.state.projects[responseId!]).toMatchObject({
      kind: 'handle_crisis',
      status: 'active',
    })
  })
})

describe('強制執行の再起案ロック (goals 5)', () => {
  function world(enforceProject?: Project) {
    const s = withHouseLeader(buildWorld(), LORD_HOUSE, LORD_LEADER)
    const { id: seizureId } = createRealEstateSeizureMut(s, {
      holdingId: HOLDING_A,
      assetId: 'ra-1' as RealEstateAssetId,
      seizerPolityId: VASSAL,
      rightfulOwner: { kind: 'house', id: LORD_HOUSE },
      startedWeek: 0,
      accumulatedUnpaidAmount: 0,
      reasonIds: [],
    })
    s.realEstateSeizures[seizureId] = {
      ...s.realEstateSeizures[seizureId]!,
      activeEnforceProjectId: PROJECT,
    }
    if (enforceProject) s.projects[PROJECT] = enforceProject
    createPressureMut(s, {
      kind: 'real_estate_seizure',
      source: { kind: 'polity', id: VASSAL },
      target: { kind: 'house', id: LORD_HOUSE },
      relatedObligation: { kind: 'real_estate_seizure', id: seizureId },
      priority: 1,
      createdWeek: 0,
      status: 'active',
      reasonIds: [],
    })
    s.nextProjectId = 50
    const next = runPressureSystem(ctxOf(s, { realEstateSeizureEnforceResistanceThreshold: 0 }))
    return next.state.realEstateSeizures[seizureId]!
  }
  const enforce = (status: string) =>
    project({
      kind: 'enforce_obligation',
      owner: { kind: 'house', id: LORD_HOUSE },
      target: { kind: 'real_estate_seizure', id: 'x' },
      status,
    })

  it('参照先の Project が消えていたら起案し直す', () => {
    const id = world().activeEnforceProjectId
    expect(id).toBeDefined()
    expect(id).not.toBe(PROJECT)
  })

  it('終了済みなら参照を外して再起案の待機に入り、進行中なら触らない', () => {
    const released = world(enforce('cancelled'))
    expect(released.activeEnforceProjectId).toBeUndefined()
    expect(released.nextEnforceAllowedWeek).toBeGreaterThan(WEEK)
    expect(world(enforce('active')).activeEnforceProjectId).toBe(PROJECT)
  })
})

describe('年末の flush (goals 5 / core 12)', () => {
  // absoluteWeek ≡ 47 (mod 48) の週に tick を走らせる
  const P2 = 'pr-2' as ProvinceId
  const yearEnd = () => {
    const s = bindProvinceToPolity(
      withProvince(buildWorld(), P2, { neighbors: [PROVINCE] }),
      P2,
      LORD,
    )
    // tick は年末に整合性検査も走るので、検査を通る最小限の形に整える
    s.provinces[PROVINCE] = { ...s.provinces[PROVINCE]!, neighbors: [P2] }
    s.holdings[HOLDING_B] = { ...s.holdings[HOLDING_B]!, nameKey: 'h2' }
    return { ...s, absoluteWeek: 48 * 10 - 2, currentYear: 9, currentWeekOfYear: 47 }
  }

  it('その週に終わった Project も結果処理を受け、二重に適用されない', () => {
    let s = withAim(yearEnd(), AIM, { kind: 'house', id: VASSAL_HOUSE }, 'patronize_artist', {
      origin: 'pressure_response',
      targetProgress: 100,
      deadlineWeek: WEEK + 4000,
    })
    s = withHouse(s, VASSAL_HOUSE, { ...s.houses[VASSAL_HOUSE]!, wealth: 100000 })
    s = withProject(
      s,
      project({
        kind: 'patronize_artist',
        owner: { kind: 'house', id: VASSAL_HOUSE },
        origin: { kind: 'aim', aimId: AIM },
        houseId: VASSAL_HOUSE,
        budget: defaultConfig.patronizeArtistCost,
        spentBudget: 0,
        currentStageKey: 'arrange_patronage',
        progress: 100,
        status: 'completed',
        terminalReason: 'completed',
      }),
    )
    const run = (state: WorldState, rng = createRng('year-end')) =>
      tick({ state, rng, config: defaultConfig })
    const first = run(s)
    expect(first.state.currentWeekOfYear).toBe(48)
    expect(first.state.projects[PROJECT]).toBeUndefined()
    const gain = defaultConfig.aimProgressGainCultureProject
    expect(first.state.aims[AIM]?.progress).toBe(gain)
    const second = run(first.state, first.rng)
    expect(second.state.aims[AIM]?.progress ?? gain).toBe(gain)
  })
})

describe('人物の目標 (goals 6, 9)', () => {
  const owner = { kind: 'person', id: VASSAL_LEADER } as const
  const OFFICE = {
    kind: 'office',
    organization: { kind: 'polity', id: LORD },
    role: 'advisor',
  } as const
  function withTask(kind: Aim['kind'], taskKind: string, over: Partial<Aim>, week = WEEK) {
    const s = withAim({ ...buildWorld(), absoluteWeek: week }, AIM, owner, kind, {
      targetProgress: 3,
      deadlineWeek: WEEK + 96,
      activeTaskId: 'task-1' as TaskId,
      ...over,
    })
    const task = {
      id: 'task-1' as TaskId,
      owner,
      assigneePersonId: VASSAL_LEADER,
      kind: taskKind,
      targetRef: { kind: 'aim', id: AIM },
      priority: 1,
      actionCost: 0,
      effortRequired: 0,
      effortDone: 0,
      createdWeek: week,
      status: 'active',
      reasonIds: [],
      difficulty: 0,
      relevantAbility: 'learning',
    } as unknown as WorldState['tasks'][TaskId] & object
    return {
      ...s,
      tasks: { ['task-1' as TaskId]: task },
      taskIndex: {
        ...s.taskIndex,
        byAssignee: { [VASSAL_LEADER as string]: ['task-1' as TaskId] },
      },
      nextTaskId: 10,
    }
  }
  // 結果 (success / failure) が出る seed を探して taskSystem を走らせる
  function runUntil(state: WorldState, difficulty: number, want: (a: Aim) => boolean) {
    const s = {
      ...state,
      tasks: {
        ['task-1' as TaskId]: { ...state.tasks['task-1' as TaskId]!, difficulty },
      },
    }
    for (let i = 0; i < 200; i++) {
      const ctx = createTickContext({ state: s, rng: createRng(`t${i}`), config: defaultConfig })
      const next = runTaskSystem(ctx)
      if (want(next.state.aims[AIM]!)) return next
    }
    throw new Error('no seed produced the wanted outcome')
  }

  it('失敗した作業は待機後にやり直し、期限を過ぎたらやり直さない', () => {
    const failed = runUntil(
      withTask('accumulate_wealth', 'seek_profitable_assignment', {}),
      100,
      (a) => a.progress === 0 && !a.activeTaskId,
    ).state
    const at = (week: number) =>
      runPersonAimMaintenanceSystem(ctxOf({ ...failed, absoluteWeek: week })).state.aims[AIM]!
    expect(at(WEEK).activeTaskId).toBeUndefined()
    const retried = runPersonAimMaintenanceSystem(ctxOf({ ...failed, absoluteWeek: WEEK + 4 }))
    const taskId = retried.state.aims[AIM]!.activeTaskId!
    expect(retried.state.tasks[taskId]?.kind).toBe('seek_profitable_assignment')
    expect(at(WEEK + 96)).toMatchObject({ status: 'failed' })
    expect(at(WEEK + 96).activeTaskId).toBeUndefined()
  })

  it('支持集めをこなしただけでは役職の目標は達成にならず、任命されなければ続ける', () => {
    const waiting = runUntil(
      withTask('obtain_office', 'seek_office_support', {
        target: OFFICE,
        targetProgress: 2,
        progress: 1,
      }),
      0,
      (a) => a.waitingReasonKey !== undefined,
    ).state
    expect(waiting.aims[AIM]).toMatchObject({ status: 'active', progress: 2 })
    const reviewed = runTaskSystem(ctxOf({ ...waiting, absoluteWeek: WEEK + 12 })).state
    const taskId = reviewed.aims[AIM]!.activeTaskId!
    expect(reviewed.tasks[taskId]?.kind).toBe('seek_office_support')
  })

  it('目標の役職に就いていれば達成になる', () => {
    let s = withAim(buildWorld(), AIM, owner, 'obtain_office', {
      targetProgress: 2,
      deadlineWeek: WEEK + 96,
      target: { ...OFFICE, organization: { kind: 'polity', id: VASSAL }, role: 'leader' },
    })
    s = { ...s, absoluteWeek: WEEK }
    const next = runPersonAimMaintenanceSystem(ctxOf(s))
    expect(next.state.aims[AIM]).toMatchObject({ status: 'succeeded', progress: 2 })
    expect(next.events.map((e) => e.type)).toContain('PERSON_AIM_SUCCEEDED')
  })
})

describe('押領・上納拒否の起案待機と目標 (runtime 3, 6, 7)', () => {
  const polityOwner = { kind: 'polity', id: VASSAL } as const

  it('execute_seizure の完了では目標は進まない', () => {
    let s = withAim(buildWorld(), AIM, polityOwner, 'seize_holding', {
      targetProgress: 100,
      target: { kind: 'holding', id: HOLDING_A },
    })
    s = withProject(
      s,
      project({
        kind: 'execute_seizure',
        origin: { kind: 'aim', aimId: AIM },
        holdingId: HOLDING_A,
        defenderPolityId: LORD,
        status: 'completed',
        terminalReason: 'completed',
        progress: 100,
      }),
    )
    expect(runProjectOutcomeSystem(ctxOf(s)).state.aims[AIM]?.progress).toBe(0)
  })

  it('押領に失敗して保護期間が付いた土地を狙う目標は終わる', () => {
    const s = withAim(buildWorld(), AIM, polityOwner, 'seize_holding', {
      targetProgress: 100,
      deadlineWeek: WEEK + 400,
      target: { kind: 'holding', id: HOLDING_A },
    })
    expect(runAimMaintenanceSystem(ctxOf(s)).state.aims[AIM]?.status).toBe('active')
    s.holdings[HOLDING_A] = { ...s.holdings[HOLDING_A]!, landClaimProtectedUntilWeek: WEEK + 10 }
    expect(runAimMaintenanceSystem(ctxOf(s)).state.aims[AIM]?.status).toBe('failed')
  })

  it('起案待機中の holding / 契約には、目標があっても Project を起こさない', () => {
    const attempt = (kind: Aim['kind'], cooled: boolean) => {
      const s = withAim(buildWorld(), AIM, polityOwner, kind, {
        target: { kind: 'holding', id: HOLDING_A },
        deadlineWeek: WEEK + 400,
      })
      const until = cooled ? WEEK + 1 : WEEK
      const contractId = 'lc-a1' as LandContractId
      s.landContracts[contractId] = {
        ...s.landContracts[contractId]!,
        taxDefaultCooldownUntilWeek: until,
      }
      handlePrepareProjectCompletionMut(
        s,
        defaultConfig,
        s.aims[AIM]!,
        VASSAL_LEADER,
        WEEK,
        () => {},
        'success',
      )
      return Object.keys(s.projects).length
    }
    expect(attempt('withhold_overlord_tax', true)).toBe(0)
    expect(attempt('withhold_overlord_tax', false)).toBe(1)
  })

  it.each([
    ['failed', 'deadline_expired', true],
    ['cancelled', 'owner_inactive', false],
  ])('Project が %s なら holding / 契約の起案待機: %s', (status, terminalReason, cooled) => {
    const run = (fields: Record<string, unknown>) =>
      runProjectOutcomeSystem(
        ctxOf(withProject(buildWorld(), project({ status, terminalReason, ...fields }))),
      ).state
    const seize = run({
      kind: 'seize_real_estate_income',
      holdingId: HOLDING_A,
      targetRealEstateAssetId: 'ra-1',
    })
    expect(seize.holdings[HOLDING_A]?.realEstateSeizureCooldownUntilWeek).toBe(
      cooled ? WEEK + defaultConfig.seizureProjectCooldownWeeks : undefined,
    )
    const withhold = run({
      kind: 'withhold_land_contract_tax',
      holdingId: HOLDING_A,
      targetLandContractId: 'lc-a1',
    })
    expect(withhold.landContracts['lc-a1' as LandContractId]?.taxDefaultCooldownUntilWeek).toBe(
      cooled ? WEEK + defaultConfig.landContractDefaultProjectCooldownWeeks : undefined,
    )
  })
})

describe('土地請求の候補 (land 5)', () => {
  it('売り手は自分が持つ holding を売りに出す', () => {
    // 買い手 BUYER は隣の province を持ち、同じ LORD から授かっている。
    const P2 = 'pr-2' as ProvinceId
    const BUYER = 'c-buyer' as PolityId
    const BUYER_HOUSE = 'h-buyer' as HouseId
    const HOLDING_C = 'hl-2' as HoldingId
    let s = withProvince(buildWorld(), P2, { neighbors: [PROVINCE] })
    s.provinces[PROVINCE] = { ...s.provinces[PROVINCE]!, neighbors: [P2] }
    s = withHouse(s, BUYER_HOUSE)
    s = withPolity(s, BUYER, {
      rank: 2,
      ownerHouseId: BUYER_HOUSE,
      capitalProvinceId: P2,
      treasury: 1e6,
    })
    s = withPolity(s, VASSAL, { ...s.polities[VASSAL]!, treasury: -1e6 })
    const c0 = 'lc-c0' as LandContractId
    const c1 = 'lc-c1' as LandContractId
    s.landContracts[c0] = {
      ...s.landContracts['lc-a0' as LandContractId]!,
      id: c0,
      provinceId: P2,
      holdingId: HOLDING_C,
    }
    s.landContracts[c1] = {
      ...s.landContracts['lc-a1' as LandContractId]!,
      id: c1,
      provinceId: P2,
      holdingId: HOLDING_C,
      parentContractId: c0,
      granteePolityId: BUYER,
    }
    s.landContractIndex.byHolding[HOLDING_C] = [c0, c1]
    s.landContractIndex.byGranteePolity[BUYER] = [c1]
    s.landContractIndex.byGranteePolity[LORD]!.push(c0)
    s.landContractIndex.byParent[c0] = c1
    s.holdingTerminalPolityCache[HOLDING_C] = BUYER
    const sold = () =>
      Object.values(runSellLandProjectGenerationSystem(ctxOf(s)).state.projects).map((p) =>
        p?.kind === 'sell_land' ? p.holdingId : undefined,
      )
    expect(sold()).toEqual([HOLDING_A])
    // province 最大の holding A が別の臣下のものなら、VASSAL に残る B だけが売り物になる
    const SIBLING = 'c-sibling' as PolityId
    const a1 = 'lc-a1' as LandContractId
    s = withPolity(s, SIBLING, { rank: 2, ownerHouseId: LORD_HOUSE, capitalProvinceId: PROVINCE })
    s.holdings[HOLDING_B] = { ...s.holdings[HOLDING_B]!, weight: 0.5 }
    s.landContracts[a1] = { ...s.landContracts[a1]!, granteePolityId: SIBLING }
    s.holdingTerminalPolityCache[HOLDING_A] = SIBLING
    s.landContractIndex.byGranteePolity[VASSAL] = ['lc-b1' as LandContractId]
    s.landContractIndex.byGranteePolity[SIBLING] = [a1]
    expect(sold()).toEqual([HOLDING_B])
  })

  it('共和国の土地や移転できない土地は請求の対象にしない', () => {
    const P2 = 'pr-2' as ProvinceId
    const CLAIMANT = 'c-claimant' as PolityId
    const HOUSE = 'h-claimant' as HouseId
    let s = withProvince(buildWorld(), P2)
    s = withHouse(s, HOUSE)
    s = withPolity(s, CLAIMANT, { rank: 2, capitalProvinceId: P2 })
    s = bindProvinceToHouseViaPolity(s, P2, CLAIMANT, HOUSE)
    expect(getClaimableHoldingOwner(s, CLAIMANT, s.holdings[HOLDING_A]!)).toBe(VASSAL)
    const { ownerHouseId: _owner, ...commonwealth } = s.polities[VASSAL]!
    void _owner
    s = { ...s, polities: { ...s.polities, [VASSAL]: commonwealth } }
    expect(getClaimableHoldingOwner(s, CLAIMANT, s.holdings[HOLDING_A]!)).toBeUndefined()
  })
})
