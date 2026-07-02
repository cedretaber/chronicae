import { describe, it, expect } from 'vitest'
import { generateWorld } from '../worldgen/generateWorld'
import {
  makeEmptyV016State,
  withProvince,
  withPolity,
  withHouse,
  withPerson,
  withHouseLeader,
  bindProvinceToHouseViaPolity,
} from '../testFixtures'
import { createRng } from '../rng/rng'
import { defaultConfig } from '../config/defaultConfig'
import { createTickContext, type TickContext } from './context'
import type { WorldState } from '../types/world'
import type { DiplomaticPlay } from '../types/diplomaticPlay'
import type {
  HoldingId,
  PolityId,
  ProvinceId,
  HouseId,
  DiplomaticPlayId,
  PersonId,
  ProjectId,
  AimId,
} from '../types/ids'
import { createWar } from '../mutations/warMutations'
import { getHoldingTerminalPolityId } from '../selectors/landContractSelectors'
import { runWarCreationSystem } from './warCreationSystem'
import { runCancelOrphanedWarsSystem } from './cancelOrphanedWarsSystem'
import { runPeaceSettlementSystem } from './peaceSettlementSystem'
import { runCleanupWarSystem } from './cleanupWarSystem'
import { emitWarDeclared, emitPeaceSettlementApplied } from './warEvents'
import type { ChangeContractTaxRateWarGoal } from '../types/war'
import { createSeizureProcessMut } from '../mutations/seizureMutations'
import type { ExecuteSeizureProject } from '../types/project'

// v0.34 §B-10: War lifecycle system のテスト。decisive-path (land 移転 / tax 実変更 / stale→white_peace)
//   は warScore が乱数なし＝CLI で全 War が white_peace に倒れる可能性があるため unit test で必ず踏ませる。

function makeCtx(world: WorldState, seed = 'war-lifecycle'): TickContext {
  // v0.42: これらは War lifecycle (creation→決着→cleanup) を検証するテストで、開戦判断そのものは
  //   対象外。勝率/性格ゲート (warEstimateSelectors / warCreationSystem.test.ts で別途検証) は OFF にし、
  //   従来どおり escalated play → War 化を確実に踏ませる。
  const config = { ...defaultConfig, winChanceWarGateEnabled: false }
  return createTickContext({ state: world, rng: createRng(seed), config })
}

function freshWorld(seed = 'war-lifecycle'): WorldState {
  return generateWorld(seed).world
}

// holding と、その terminal owner / 別の active polity を 1 組返す。
function pickHoldingAndPolities(world: WorldState): {
  holdingId: HoldingId
  owner: PolityId
  other: PolityId
} {
  const activePolities = Object.values(world.polities)
    .filter((p) => p && p.active)
    .map((p) => p.id)
  for (const hid of Object.keys(world.holdings) as HoldingId[]) {
    const owner = getHoldingTerminalPolityId(world, hid)
    if (!owner || !world.polities[owner]?.active) continue
    const other = activePolities.find((id) => (id as string) !== (owner as string))
    if (!other) continue
    return { holdingId: hid, owner, other }
  }
  throw new Error('no suitable holding/polities in generated world')
}

// escalated land_claim play を注入する。
function injectEscalatedLandClaim(
  world: WorldState,
  playId: string,
  initiator: PolityId,
  target: PolityId,
  holdingId: HoldingId,
): void {
  const holding = world.holdings[holdingId]
  const firstProvinceId = (Object.keys(world.provinces)[0] ?? 'pr-0') as ProvinceId
  const provinceId = holding ? holding.provinceId : firstProvinceId
  const play: DiplomaticPlay = {
    id: playId as DiplomaticPlayId,
    kind: 'land_claim',
    initiator: { kind: 'polity', id: initiator },
    target: { kind: 'polity', id: target },
    issue: { kind: 'land_claim', holdingId, provinceId },
    status: 'escalated',
    startedWeek: world.absoluteWeek,
    deadlineWeek: world.absoluteWeek + 48,
    progress: 10,
    tension: 70,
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
  world.diplomaticPlays[play.id] = play
}

// rank 互換な 2 polity + 移転可能な holding を持つ統制 fixture (旧 conflict test の setupLTD と同等)。
//   generateWorld の任意 rank では applyLandContractTransferGoal の rank invariant に阻まれるため、
//   transfer 成功を確実にしたい decisive test ではこちらを使う。
function setupTransferableHolding(): {
  world: WorldState
  holdingId: HoldingId
  attacker: PolityId
  defender: PolityId
  attackerHouseId: HouseId
  defenderHouseId: HouseId
} {
  let s = makeEmptyV016State()
  const pAtt = 'pr-att' as ProvinceId
  const pDef = 'pr-def' as ProvinceId
  const attacker = 'c-att' as PolityId
  const defender = 'c-def' as PolityId
  const hAtt = 'h-att' as HouseId
  const hDef = 'h-def' as HouseId
  s = withProvince(s, pAtt, { neighbors: [pDef] })
  s = withProvince(s, pDef, { neighbors: [pAtt] })
  s = withHouse(s, hAtt, { seatProvinceId: pAtt, wealth: 200 })
  s = withHouse(s, hDef, { seatProvinceId: pDef, wealth: 50 })
  s = withPolity(s, attacker, { rank: 2, treasury: 2000, capitalProvinceId: pAtt })
  s = withPolity(s, defender, { rank: 3, treasury: 500, capitalProvinceId: pDef })
  s = bindProvinceToHouseViaPolity(s, pAtt, attacker, hAtt)
  s = bindProvinceToHouseViaPolity(s, pDef, defender, hDef)
  const holdingId = s.provinces[pDef]?.holdingIds[0]
  if (!holdingId) throw new Error('no holding in defender province')
  return { world: s, holdingId, attacker, defender, attackerHouseId: hAtt, defenderHouseId: hDef }
}

// v0.66 関係性レイヤー: House に当主 (living leader) を接ぎ足す (Task 4 の withRulingHouses と同型)。
function withRulingHouseLeader(
  state: WorldState,
  houseId: HouseId,
  leaderId: PersonId,
): WorldState {
  let s = withPerson(state, leaderId, { houseId })
  s = withHouseLeader(s, houseId, leaderId)
  return s
}

describe('WarCreationSystem (§6)', () => {
  it('escalated land_claim → War 1 件生成 + play=resolved_by_conflict + WAR_DECLARED', () => {
    // §6.5: WarCreation は rank invariant 上 transfer 可能な goal のみ War 化する。generateWorld の
    //   任意 rank holding では canTransferLandContract に阻まれるため、移転可能な統制 fixture を使う。
    const { world, holdingId, attacker, defender } = setupTransferableHolding()
    injectEscalatedLandClaim(world, 'dp-a', attacker, defender, holdingId)
    const before = Object.keys(world.wars).length

    const next = runWarCreationSystem(makeCtx(world))

    expect(Object.keys(next.state.wars).length).toBe(before + 1)
    expect(next.state.diplomaticPlays['dp-a' as DiplomaticPlayId]?.status).toBe(
      'resolved_by_conflict',
    )
    expect(next.events.some((e) => e.type === 'WAR_DECLARED')).toBe(true)
    const war = Object.values(next.state.wars).find((w) => w?.originDiplomaticPlayId === 'dp-a')
    expect(war?.status).toBe('active')
    expect(war?.warGoals[0]?.kind).toBe('transfer_land_contract')
  })

  it('同一 holding の 2 件目 escalated land_claim は dedup で cancelled・War は増えない', () => {
    const { world, holdingId, attacker, defender } = setupTransferableHolding()
    injectEscalatedLandClaim(world, 'dp-a', attacker, defender, holdingId)
    injectEscalatedLandClaim(world, 'dp-b', attacker, defender, holdingId)
    const before = Object.keys(world.wars).length

    const next = runWarCreationSystem(makeCtx(world))

    expect(Object.keys(next.state.wars).length).toBe(before + 1)
    expect(next.state.diplomaticPlays['dp-a' as DiplomaticPlayId]?.status).toBe(
      'resolved_by_conflict',
    )
    expect(next.state.diplomaticPlays['dp-b' as DiplomaticPlayId]?.status).toBe('cancelled')
  })

  // v0.45.2 同家戦争防止ゲート
  it('同じ支配家の polity 同士の escalated play は war 化されず cancelled に倒れる', () => {
    const { world, holdingId, attacker, defender } = setupTransferableHolding()
    // 両 polity の支配家を同一に収束させる (play 開始後の相続・征服を模擬)
    world.polities[defender] = {
      ...world.polities[defender]!,
      ownerHouseId: world.polities[attacker]!.ownerHouseId!,
    }
    injectEscalatedLandClaim(world, 'dp-a', attacker, defender, holdingId)
    const before = Object.keys(world.wars).length

    const next = runWarCreationSystem(makeCtx(world))

    expect(Object.keys(next.state.wars).length).toBe(before)
    expect(next.state.diplomaticPlays['dp-a' as DiplomaticPlayId]?.status).toBe('cancelled')
    expect(next.events.some((e) => e.type === 'WAR_DECLARED')).toBe(false)
  })

  it('反対側 primary と同じ支配家の supporter は copy filter で落ちる (v0.45.2)', () => {
    const { world, holdingId, attacker, defender } = setupTransferableHolding()
    // defender の支配家に属する polity を attacker 側 supporter として注入
    const s = withPolity(world, 'c-sup' as PolityId, {
      rank: 2,
      treasury: 100,
      ownerHouseId: world.polities[defender]!.ownerHouseId!,
    })
    injectEscalatedLandClaim(s, 'dp-a', attacker, defender, holdingId)
    s.diplomaticPlays['dp-a' as DiplomaticPlayId] = {
      ...s.diplomaticPlays['dp-a' as DiplomaticPlayId]!,
      initiatorSupporters: [
        { actor: { kind: 'polity', id: 'c-sup' as PolityId }, joinedWeek: 0, commitment: 50 },
      ],
    }

    const next = runWarCreationSystem(makeCtx(s))

    const war = Object.values(next.state.wars).find((w) => w?.originDiplomaticPlayId === 'dp-a')
    expect(war).toBeDefined()
    expect(war?.attacker.participants).toHaveLength(1)
    expect(next.events.some((e) => e.type === 'WAR_PARTICIPANT_JOINED')).toBe(false)
  })

  // v0.43 §10.3a/§10.4: supporter copy filter
  it('play の supporter が copy filter を通過して War participants に入り WAR_PARTICIPANT_JOINED が出る', () => {
    const { world, holdingId, attacker, defender } = setupTransferableHolding()
    const s = withPolity(world, 'c-sup' as PolityId, { rank: 2, treasury: 100 })
    injectEscalatedLandClaim(s, 'dp-a', attacker, defender, holdingId)
    s.diplomaticPlays['dp-a' as DiplomaticPlayId] = {
      ...s.diplomaticPlays['dp-a' as DiplomaticPlayId]!,
      initiatorSupporters: [
        { actor: { kind: 'polity', id: 'c-sup' as PolityId }, joinedWeek: 0, commitment: 50 },
      ],
    }

    const next = runWarCreationSystem(makeCtx(s))

    const war = Object.values(next.state.wars).find((w) => w?.originDiplomaticPlayId === 'dp-a')
    expect(war?.attacker.participants).toHaveLength(2)
    expect(war?.attacker.participants[1]).toMatchObject({
      actor: { kind: 'polity', id: 'c-sup' },
      primary: false,
    })
    expect(next.state.warIndex.byParticipant['polity:c-sup']).toContain(war!.id)
    expect(next.events.some((e) => e.type === 'WAR_PARTICIPANT_JOINED')).toBe(true)
  })

  it('他 active War 参加中の supporter は copy filter で落ち、event も出ない (War は続行)', () => {
    const { world, holdingId, attacker, defender } = setupTransferableHolding()
    let s = withPolity(world, 'c-sup' as PolityId, { rank: 2, treasury: 100 })
    s = withPolity(s, 'c-other' as PolityId, { rank: 2, treasury: 100 })
    // supporter を既存の active War に参加させておく
    createWar(s, {
      attacker: { kind: 'polity', id: 'c-sup' as PolityId },
      defender: { kind: 'polity', id: 'c-other' as PolityId },
      warGoals: [],
      targetWarScore: 50,
      startedWeek: s.absoluteWeek,
    })
    injectEscalatedLandClaim(s, 'dp-a', attacker, defender, holdingId)
    s.diplomaticPlays['dp-a' as DiplomaticPlayId] = {
      ...s.diplomaticPlays['dp-a' as DiplomaticPlayId]!,
      initiatorSupporters: [
        { actor: { kind: 'polity', id: 'c-sup' as PolityId }, joinedWeek: 0, commitment: 50 },
      ],
    }

    const next = runWarCreationSystem(makeCtx(s))

    const war = Object.values(next.state.wars).find((w) => w?.originDiplomaticPlayId === 'dp-a')
    expect(war).toBeDefined()
    expect(war?.attacker.participants).toHaveLength(1)
    expect(next.events.some((e) => e.type === 'WAR_PARTICIPANT_JOINED')).toBe(false)
  })

  it('同 tick に 2 play が escalate しても同一 supporter は先に処理された War のみに入る (§10.3a 逐次要件)', () => {
    // 2 組目の attacker/defender + 移転可能 holding を追加 (rank 2 → rank 3)
    const { world, holdingId, attacker, defender } = setupTransferableHolding()
    let s = world
    const pAtt2 = 'pr-att2' as ProvinceId
    const pDef2 = 'pr-def2' as ProvinceId
    const attacker2 = 'c-att2' as PolityId
    const defender2 = 'c-def2' as PolityId
    s = withProvince(s, pAtt2, { neighbors: [pDef2] })
    s = withProvince(s, pDef2, { neighbors: [pAtt2] })
    s = withHouse(s, 'h-att2' as HouseId, { seatProvinceId: pAtt2, wealth: 200 })
    s = withHouse(s, 'h-def2' as HouseId, { seatProvinceId: pDef2, wealth: 50 })
    s = withPolity(s, attacker2, { rank: 2, treasury: 2000, capitalProvinceId: pAtt2 })
    s = withPolity(s, defender2, { rank: 3, treasury: 500, capitalProvinceId: pDef2 })
    s = bindProvinceToHouseViaPolity(s, pAtt2, attacker2, 'h-att2' as HouseId)
    s = bindProvinceToHouseViaPolity(s, pDef2, defender2, 'h-def2' as HouseId)
    const holdingId2 = s.provinces[pDef2]!.holdingIds[0]!
    s = withPolity(s, 'c-sup' as PolityId, { rank: 2, treasury: 100 })

    injectEscalatedLandClaim(s, 'dp-a', attacker, defender, holdingId)
    injectEscalatedLandClaim(s, 'dp-b', attacker2, defender2, holdingId2)
    const supporter = {
      actor: { kind: 'polity' as const, id: 'c-sup' as PolityId },
      joinedWeek: 0,
      commitment: 50,
    }
    s.diplomaticPlays['dp-a' as DiplomaticPlayId] = {
      ...s.diplomaticPlays['dp-a' as DiplomaticPlayId]!,
      initiatorSupporters: [supporter],
    }
    s.diplomaticPlays['dp-b' as DiplomaticPlayId] = {
      ...s.diplomaticPlays['dp-b' as DiplomaticPlayId]!,
      initiatorSupporters: [supporter],
    }

    const next = runWarCreationSystem(makeCtx(s))

    const warA = Object.values(next.state.wars).find((w) => w?.originDiplomaticPlayId === 'dp-a')
    const warB = Object.values(next.state.wars).find((w) => w?.originDiplomaticPlayId === 'dp-b')
    expect(warA).toBeDefined()
    expect(warB).toBeDefined()
    // 列挙は play id 昇順 → dp-a が先に処理され supporter を獲得、dp-b では他 War 参加中で落ちる
    expect(warA?.attacker.participants).toHaveLength(2)
    expect(warB?.attacker.participants).toHaveLength(1)
    expect(next.state.warIndex.byParticipant['polity:c-sup']).toEqual([warA!.id])
  })

  // v0.43 Phase 8 (§16): 独立叛乱 rebel side の supporter が War にコピーされる
  it('revolt_negotiation の rebel commonwealth の supporter が popular_revolt_independence War に入る', () => {
    let s = makeEmptyV016State()
    const pRev = 'pr-rev' as ProvinceId
    const holder = 'c-holder' as PolityId
    const cw = 'c-cw' as PolityId
    s = withProvince(s, pRev, {})
    s = withHouse(s, 'h-holder' as HouseId, { seatProvinceId: pRev, wealth: 100 })
    s = withPolity(s, holder, { rank: 2, treasury: 500, capitalProvinceId: pRev })
    s = bindProvinceToHouseViaPolity(s, pRev, holder, 'h-holder' as HouseId)
    const holdingId = s.provinces[pRev]!.holdingIds[0]!
    s = withPolity(s, cw, {
      kind: 'commonwealth',
      revoltState: { kind: 'revolting', revoltDefaultIds: [] },
      origin: {
        kind: 'popular_revolt',
        originalPolityId: holder,
        provinceId: pRev,
        holdingIds: [holdingId],
        popClass: 'lower',
        leaderPersonId: 'pe-rebel' as never,
        startedWeek: 0,
      },
    })
    s = withPolity(s, 'c-sup' as PolityId, { rank: 2, treasury: 100 })

    const play: DiplomaticPlay = {
      id: 'dp-rev' as DiplomaticPlayId,
      kind: 'revolt_negotiation',
      initiator: { kind: 'polity', id: cw },
      target: { kind: 'polity', id: holder },
      primaryDemand: { kind: 'status_quo' },
      status: 'escalated',
      startedWeek: s.absoluteWeek,
      deadlineWeek: s.absoluteWeek + 48,
      progress: 0,
      tension: 80,
      initiatorPreparation: 0,
      initiatorLeverage: 0,
      initiatorCommitment: 0,
      targetPreparation: 0,
      targetLeverage: 0,
      targetCommitment: 0,
      initiatorSupporters: [
        { actor: { kind: 'polity', id: 'c-sup' as PolityId }, joinedWeek: 0, commitment: 50 },
      ],
      targetSupporters: [],
      initiatorActiveTaskIds: [],
      targetActiveTaskIds: [],
      offerHistoryIds: [],
    }
    s.diplomaticPlays[play.id] = play

    const next = runWarCreationSystem(makeCtx(s))

    const war = Object.values(next.state.wars).find((w) => w?.originDiplomaticPlayId === 'dp-rev')
    expect(war).toBeDefined()
    expect(war?.warGoals[0]?.kind).toBe('popular_revolt_independence')
    expect(war?.attacker.participants).toHaveLength(2)
    expect(war?.attacker.participants[1]).toMatchObject({
      actor: { kind: 'polity', id: 'c-sup' },
      primary: false,
    })
    expect(next.events.some((e) => e.type === 'WAR_PARTICIPANT_JOINED')).toBe(true)
  })

  it('変換不能 (holding 消失) な escalated land_claim は cancelled・War 生成なし', () => {
    const world = freshWorld()
    const { owner, other } = pickHoldingAndPolities(world)
    injectEscalatedLandClaim(world, 'dp-x', other, owner, 'hl-999999' as HoldingId)
    const before = Object.keys(world.wars).length

    const next = runWarCreationSystem(makeCtx(world))

    expect(Object.keys(next.state.wars).length).toBe(before)
    expect(next.state.diplomaticPlays['dp-x' as DiplomaticPlayId]?.status).toBe('cancelled')
  })
})

// v0.66 関係性レイヤー: escalated land_claim/tax play → War 化時の hostile-act 書き込み (dbd6d77)。
describe('WarCreationSystem hostile-act writeback (v0.66)', () => {
  it('escalated land_claim が War 化すると被侵略側統治家当主に war_declared デルタが書き込まれる', () => {
    const { world, holdingId, attacker, defender, attackerHouseId, defenderHouseId } =
      setupTransferableHolding()
    const attackerLeader = 'pe-atk-hostile-1' as PersonId
    const defenderLeader = 'pe-def-hostile-1' as PersonId
    let w = withRulingHouseLeader(world, attackerHouseId, attackerLeader)
    w = withRulingHouseLeader(w, defenderHouseId, defenderLeader)
    injectEscalatedLandClaim(w, 'dp-a', attacker, defender, holdingId)

    const next = runWarCreationSystem(makeCtx(w))

    const war = Object.values(next.state.wars).find((wr) => wr?.originDiplomaticPlayId === 'dp-a')
    expect(war).toBeDefined()
    const delta = defaultConfig.hostileActAttitudeDeltas.war_declared
    // 被侵略側 (defender) 当主 → 侵略側統治家: victim デルタのみ (aggressorRespect=0 で双方向書き込みなし)。
    expect(next.state.persons[defenderLeader]?.attitudes[`house:${attackerHouseId}`]).toEqual({
      affection: delta.victimAffection,
      respect: delta.victimRespect,
    })
    expect(
      next.state.persons[attackerLeader]?.attitudes[`house:${defenderHouseId}`],
    ).toBeUndefined()
  })

  it('revolt_negotiation の War 化は war_declared を書き込まない (revolt は国内なので対象外)', () => {
    let s = makeEmptyV016State()
    const pRev = 'pr-rev-h' as ProvinceId
    const holder = 'c-holder-h' as PolityId
    const cw = 'c-cw-h' as PolityId
    const holderHouseId = 'h-holder-h' as HouseId
    s = withProvince(s, pRev, {})
    s = withHouse(s, holderHouseId, { seatProvinceId: pRev, wealth: 100 })
    s = withPolity(s, holder, { rank: 2, treasury: 500, capitalProvinceId: pRev })
    s = bindProvinceToHouseViaPolity(s, pRev, holder, holderHouseId)
    const holdingId = s.provinces[pRev]!.holdingIds[0]!
    s = withPolity(s, cw, {
      kind: 'commonwealth',
      revoltState: { kind: 'revolting', revoltDefaultIds: [] },
      origin: {
        kind: 'popular_revolt',
        originalPolityId: holder,
        provinceId: pRev,
        holdingIds: [holdingId],
        popClass: 'lower',
        leaderPersonId: 'pe-rebel-h' as never,
        startedWeek: 0,
      },
    })
    const holderLeader = 'pe-holder-h-leader' as PersonId
    s = withRulingHouseLeader(s, holderHouseId, holderLeader)

    const play: DiplomaticPlay = {
      id: 'dp-rev-h' as DiplomaticPlayId,
      kind: 'revolt_negotiation',
      initiator: { kind: 'polity', id: cw },
      target: { kind: 'polity', id: holder },
      primaryDemand: { kind: 'status_quo' },
      status: 'escalated',
      startedWeek: s.absoluteWeek,
      deadlineWeek: s.absoluteWeek + 48,
      progress: 0,
      tension: 80,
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
    s.diplomaticPlays[play.id] = play

    const next = runWarCreationSystem(makeCtx(s))

    const war = Object.values(next.state.wars).find(
      (wr) => wr?.originDiplomaticPlayId === 'dp-rev-h',
    )
    expect(war).toBeDefined()
    expect(next.events.some((e) => e.type === 'RELATION_BECAME_HOSTILE')).toBe(false)
    expect(next.events.some((e) => e.type === 'RELATION_BECAME_FEUD')).toBe(false)
    expect(next.state.persons[holderLeader]?.attitudes[`polity:${cw}`]).toBeUndefined()
  })
})

// v0.35: WarProgressSystem (§7) は WarManeuverSystem に置換。lastWarWeek 更新 / dead-participant guard の
//   等価カバレッジは warManeuverSystem.test.ts に移管した (per-tick drift 撤廃で warScore の符号確定テストは廃止)。

describe('cancelOrphanedWarsSystem (§7.9)', () => {
  it('participant が inactive 化した active War を cancelled + endedWeek + WAR_ENDED', () => {
    const world = freshWorld()
    const { holdingId, owner, other } = pickHoldingAndPolities(world)
    const war = createWar(world, {
      attacker: { kind: 'polity', id: other },
      defender: { kind: 'polity', id: owner },
      warGoals: [
        {
          kind: 'transfer_land_contract',
          holdingId,
          fromPolityId: owner,
          toPolityId: other,
          requiredWarScore: 60,
        },
      ],
      targetWarScore: 60,
      startedWeek: world.absoluteWeek,
    })
    const d = world.polities[owner]!
    world.polities[owner] = { ...d, active: false }

    const next = runCancelOrphanedWarsSystem(makeCtx(world))
    const w = next.state.wars[war.id]
    expect(w?.status).toBe('cancelled')
    expect(w?.endedWeek).toBe(world.absoluteWeek)
    expect(next.events.some((e) => e.type === 'WAR_ENDED')).toBe(true)
  })

  // v0.43 §15.2 経路 B: supporter inactive → 無音除去・War 継続
  it('supporter が inactive 化したら participant から無音除去し War は継続する (v0.43 §15.2)', () => {
    const world = freshWorld()
    const { owner, other } = pickHoldingAndPolities(world)
    const s = withPolity(world, 'c-sup' as PolityId, { rank: 2, treasury: 100 })
    const war = createWar(s, {
      attacker: { kind: 'polity', id: other },
      defender: { kind: 'polity', id: owner },
      warGoals: [
        {
          kind: 'transfer_land_contract',
          holdingId: Object.keys(s.holdings)[0] as HoldingId,
          fromPolityId: owner,
          toPolityId: other,
          requiredWarScore: 60,
        },
      ],
      targetWarScore: 60,
      startedWeek: s.absoluteWeek,
      attackerSupporters: [{ actor: { kind: 'polity', id: 'c-sup' as PolityId } }],
    })
    s.polities['c-sup' as PolityId] = { ...s.polities['c-sup' as PolityId]!, active: false }

    const next = runCancelOrphanedWarsSystem(makeCtx(s))
    const w = next.state.wars[war.id]
    expect(w?.status).toBe('active')
    expect(w?.attacker.participants).toHaveLength(1)
    expect(next.state.warIndex.byParticipant['polity:c-sup']).toBeUndefined()
    // 無音除去 — WAR_ENDED もその他 event も出ない
    expect(next.events.filter((e) => e.type === 'WAR_ENDED')).toHaveLength(0)
  })
})

describe('PeaceSettlementSystem (§8) — decisive paths', () => {
  it('attacker_won: transfer goal が holding を実際に移転する', () => {
    const { world, holdingId, attacker, defender } = setupTransferableHolding()
    const war = createWar(world, {
      attacker: { kind: 'polity', id: attacker },
      defender: { kind: 'polity', id: defender },
      warGoals: [
        {
          kind: 'transfer_land_contract',
          holdingId,
          fromPolityId: defender,
          toPolityId: attacker,
          requiredWarScore: 60,
        },
      ],
      targetWarScore: 60,
      startedWeek: world.absoluteWeek,
    })
    // warScore を target まで進めて attacker 勝利を発火。
    world.wars[war.id] = { ...world.wars[war.id]!, warScore: 60 }
    expect(getHoldingTerminalPolityId(world, holdingId)).toBe(defender)

    const next = runPeaceSettlementSystem(makeCtx(world))
    expect(next.state.wars[war.id]?.status).toBe('attacker_won')
    expect(getHoldingTerminalPolityId(next.state, holdingId)).toBe(attacker)
    expect(next.events.some((e) => e.type === 'WAR_WON')).toBe(true)
    expect(next.events.some((e) => e.type === 'WAR_LOST')).toBe(true)
  })

  it('attacker_won: tax goal が landContract の税率を実際に変更する', () => {
    const world = freshWorld()
    // holdingId を持つ非 root の landContract を 1 件選ぶ (root は adjustLandContractTaxRate が no-op)。
    const contract = Object.values(world.landContracts).find(
      (c) => c && c.holdingId !== undefined && c.parentContractId !== undefined,
    )
    expect(contract).toBeDefined()
    const holdingId = contract!.holdingId!
    const grantee = contract!.granteePolityId
    const attacker = Object.values(world.polities).find(
      (p) => p && p.active && (p.id as string) !== (grantee as string),
    )!.id
    const war = createWar(world, {
      attacker: { kind: 'polity', id: attacker },
      defender: { kind: 'polity', id: grantee },
      warGoals: [
        {
          kind: 'change_contract_tax_rate',
          holdingId,
          landContractId: contract!.id,
          baseTaxRateToGrantor: 0.2,
          newTaxRateToGrantor: 0.3,
          requiredWarScore: 50,
        },
      ],
      targetWarScore: 50,
      startedWeek: world.absoluteWeek,
    })
    world.wars[war.id] = { ...world.wars[war.id]!, warScore: 50 }

    const next = runPeaceSettlementSystem(makeCtx(world))
    expect(next.state.wars[war.id]?.status).toBe('attacker_won')
    expect(next.state.landContracts[contract!.id]?.terms.taxRateToGrantor).toBe(0.3)
    expect(next.events.some((e) => e.type === 'PEACE_SETTLEMENT_APPLIED')).toBe(true)
  })

  it('reduction 契約取消し goal で defender に除去対象 (非 root 契約) が無い → white_peace・偽の解除を出さない (§6.69)', () => {
    // overlord が主権者 (root のみ保持) の場合、reduction-elimination は除去対象が無く no-op になる。
    // 旧実装は applied:true で「解除された」を emit し同一 holding への解除戦争が無限再発した。
    const world = freshWorld()
    // root contract を持つ holding を選び、その root grantee (主権者) を defender にする。
    const root = Object.values(world.landContracts).find(
      (c) => c && c.holdingId !== undefined && c.parentContractId === undefined,
    )!
    const holdingId = root.holdingId!
    const sovereign = root.granteePolityId
    const childId = world.landContractIndex.byParent[root.id]
    const child = childId ? world.landContracts[childId] : undefined
    expect(child).toBeDefined() // 子契約 (actor) が存在する chain を前提にする
    const attacker = child!.granteePolityId
    const war = createWar(world, {
      attacker: { kind: 'polity', id: attacker },
      defender: { kind: 'polity', id: sovereign },
      warGoals: [
        {
          kind: 'change_contract_tax_rate',
          holdingId,
          landContractId: child!.id,
          baseTaxRateToGrantor: 0.1,
          newTaxRateToGrantor: defaultConfig.taxRevisionMinRate, // 境界 = 取消し意図
          requiredWarScore: 50,
        },
      ],
      targetWarScore: 50,
      startedWeek: world.absoluteWeek,
    })
    world.wars[war.id] = { ...world.wars[war.id]!, warScore: 50 }

    const next = runPeaceSettlementSystem(makeCtx(world))
    // 除去対象が無い → 安全終結 (white_peace)。偽の「解除」イベントを出さない。
    expect(next.state.wars[war.id]?.status).toBe('white_peace')
    expect(
      next.events.some(
        (e) =>
          e.type === 'PEACE_SETTLEMENT_APPLIED' &&
          e.messageKey === 'war.peace_settlement.dissolve_contract',
      ),
    ).toBe(false)
  })

  it('stale な transfer goal (fromPolity が現 grantee でない) は white_peace に落ち land は不変', () => {
    const world = freshWorld()
    const { holdingId, owner, other } = pickHoldingAndPolities(world)
    // fromPolityId に owner でない polity (other) を指定 → chain に該当 contract 無し → stale。
    const stranger = Object.values(world.polities).find(
      (p) =>
        p &&
        p.active &&
        (p.id as string) !== (owner as string) &&
        (p.id as string) !== (other as string),
    )?.id
    const fromStale = stranger ?? other
    const war = createWar(world, {
      attacker: { kind: 'polity', id: other },
      defender: { kind: 'polity', id: owner },
      warGoals: [
        {
          kind: 'transfer_land_contract',
          holdingId,
          fromPolityId: fromStale,
          toPolityId: other,
          requiredWarScore: 60,
        },
      ],
      targetWarScore: 60,
      startedWeek: world.absoluteWeek,
    })
    world.wars[war.id] = { ...world.wars[war.id]!, warScore: 60 }

    const next = runPeaceSettlementSystem(makeCtx(world))
    expect(next.state.wars[war.id]?.status).toBe('white_peace')
    // 移転していない。
    expect(getHoldingTerminalPolityId(next.state, holdingId)).toBe(owner)
    expect(next.events.some((e) => e.type === 'WAR_ENDED')).toBe(true)
  })

  it('開戦後に両 primary の支配家が同一に収束した War は white_peace で能動終結する (v0.45.2)', () => {
    const { world, holdingId, attacker, defender } = setupTransferableHolding()
    const war = createWar(world, {
      attacker: { kind: 'polity', id: attacker },
      defender: { kind: 'polity', id: defender },
      warGoals: [
        {
          kind: 'transfer_land_contract',
          holdingId,
          fromPolityId: defender,
          toPolityId: attacker,
          requiredWarScore: 60,
        },
      ],
      targetWarScore: 60,
      startedWeek: world.absoluteWeek,
    })
    // 開戦後に defender の支配家が attacker と同一に収束 (相続・征服を模擬)
    world.polities[defender] = {
      ...world.polities[defender]!,
      ownerHouseId: world.polities[attacker]!.ownerHouseId!,
    }

    const next = runPeaceSettlementSystem(makeCtx(world))
    expect(next.state.wars[war.id]?.status).toBe('white_peace')
    expect(getHoldingTerminalPolityId(next.state, holdingId)).toBe(defender)
    expect(next.events.some((e) => e.type === 'WAR_ENDED')).toBe(true)
  })

  it('timeout (maxWarDurationWeeks 超過) で拮抗 War が white_peace 終結する', () => {
    const world = freshWorld()
    const { holdingId, owner, other } = pickHoldingAndPolities(world)
    const war = createWar(world, {
      attacker: { kind: 'polity', id: other },
      defender: { kind: 'polity', id: owner },
      warGoals: [
        {
          kind: 'transfer_land_contract',
          holdingId,
          fromPolityId: owner,
          toPolityId: other,
          requiredWarScore: 60,
        },
      ],
      targetWarScore: 60,
      // 拮抗 (warScore 0) のまま maxWarDurationWeeks 経過させる。
      startedWeek: world.absoluteWeek - defaultConfig.maxWarDurationWeeks,
    })

    const next = runPeaceSettlementSystem(makeCtx(world))
    expect(next.state.wars[war.id]?.status).toBe('white_peace')
    expect(next.state.wars[war.id]?.endedWeek).toBe(world.absoluteWeek)
  })
})

// v0.66 関係性レイヤー (relation-layer-design.md §1/§4): 戦争決着の hostile act 書き込み。
describe('PeaceSettlementSystem hostile-act writeback (v0.66)', () => {
  it('records war_territory_lost on attacker-won transfer_land_contract', () => {
    const { world, holdingId, attacker, defender, attackerHouseId, defenderHouseId } =
      setupTransferableHolding()
    const attackerLeader = 'pe-atk-leader-1' as PersonId
    const defenderLeader = 'pe-def-leader-1' as PersonId
    let w = withRulingHouseLeader(world, attackerHouseId, attackerLeader)
    w = withRulingHouseLeader(w, defenderHouseId, defenderLeader)

    const war = createWar(w, {
      attacker: { kind: 'polity', id: attacker },
      defender: { kind: 'polity', id: defender },
      warGoals: [
        {
          kind: 'transfer_land_contract',
          holdingId,
          fromPolityId: defender,
          toPolityId: attacker,
          requiredWarScore: 60,
        },
      ],
      targetWarScore: 60,
      startedWeek: w.absoluteWeek,
    })
    w.wars[war.id] = { ...w.wars[war.id]!, warScore: 60 }

    const next = runPeaceSettlementSystem(makeCtx(w))

    expect(next.state.wars[war.id]?.status).toBe('attacker_won')
    const delta = defaultConfig.hostileActAttitudeDeltas.war_territory_lost
    expect(next.state.persons[defenderLeader]?.attitudes[`house:${attackerHouseId}`]).toEqual({
      affection: delta.victimAffection,
      respect: delta.victimRespect,
    })
  })

  it('records war_repelled on defender-won (non-seizure war)', () => {
    const { world, holdingId, attacker, defender, attackerHouseId, defenderHouseId } =
      setupTransferableHolding()
    const attackerLeader = 'pe-atk-leader-2' as PersonId
    const defenderLeader = 'pe-def-leader-2' as PersonId
    let w = withRulingHouseLeader(world, attackerHouseId, attackerLeader)
    w = withRulingHouseLeader(w, defenderHouseId, defenderLeader)

    const war = createWar(w, {
      attacker: { kind: 'polity', id: attacker },
      defender: { kind: 'polity', id: defender },
      warGoals: [
        {
          kind: 'transfer_land_contract',
          holdingId,
          fromPolityId: defender,
          toPolityId: attacker,
          requiredWarScore: 60,
        },
      ],
      targetWarScore: 60,
      startedWeek: w.absoluteWeek,
    })
    w.wars[war.id] = { ...w.wars[war.id]!, warScore: -60 }

    const next = runPeaceSettlementSystem(makeCtx(w))

    expect(next.state.wars[war.id]?.status).toBe('defender_won')
    const delta = defaultConfig.hostileActAttitudeDeltas.war_repelled
    // 防御側当主 → 攻撃側統治家: victim 側デルタ (侮り)
    expect(next.state.persons[defenderLeader]?.attitudes[`house:${attackerHouseId}`]).toEqual({
      affection: delta.victimAffection,
      respect: delta.victimRespect,
    })
    // 攻撃側当主 → 防御側統治家: aggressorRespect のみ (見直す)
    expect(next.state.persons[attackerLeader]?.attitudes[`house:${defenderHouseId}`]).toEqual({
      affection: 0,
      respect: delta.aggressorRespect,
    })
  })

  it('does not record war_* acts for resolve_seizure wars (seizure act only)', () => {
    // War の attacker = 押領 defender (被押領側・抵抗者)、War の defender = 押領 aggressor。
    // War defender_won = 押領 aggressor 勝利 = 押領成功 (settleDefenderWon の resolve_seizure 分岐)。
    let s = makeEmptyV016State()
    const provinceId = 'pr-sz' as ProvinceId
    const seizureAggressor = 'c-sz-agg' as PolityId
    const seizureDefender = 'c-sz-def' as PolityId
    const aggressorHouseId = 'h-sz-agg' as HouseId
    const defenderHouseId = 'h-sz-def' as HouseId
    const aggressorLeader = 'pe-sz-agg-leader' as PersonId
    const defenderLeader = 'pe-sz-def-leader' as PersonId

    s = withProvince(s, provinceId)
    s = withHouse(s, aggressorHouseId)
    s = withHouse(s, defenderHouseId)
    s = withPolity(s, seizureAggressor, { rank: 2, capitalProvinceId: provinceId })
    s = withPolity(s, seizureDefender, { rank: 2, capitalProvinceId: provinceId })
    s = bindProvinceToHouseViaPolity(s, provinceId, seizureDefender, defenderHouseId)
    s = withPolity(s, seizureAggressor, {
      ...s.polities[seizureAggressor]!,
      ownerHouseId: aggressorHouseId,
    })
    s = withRulingHouseLeader(s, aggressorHouseId, aggressorLeader)
    s = withRulingHouseLeader(s, defenderHouseId, defenderLeader)

    const holdingId = s.provinces[provinceId]?.holdingIds[0] as HoldingId
    const aggressorProjectId = 'proj-sz-1' as ProjectId
    const project: ExecuteSeizureProject = {
      id: aggressorProjectId,
      owner: { kind: 'polity', id: seizureAggressor },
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
      defenderPolityId: seizureDefender,
    }
    s = { ...s, projects: { ...s.projects, [aggressorProjectId]: project } }

    const seizureProcessId = createSeizureProcessMut(
      s,
      defaultConfig,
      seizureAggressor,
      seizureDefender,
      holdingId,
      'ai-test' as AimId,
      aggressorProjectId,
      0,
    )
    s.seizureProcesses[seizureProcessId] = {
      ...s.seizureProcesses[seizureProcessId]!,
      status: 'contested',
    }

    const war = createWar(s, {
      attacker: { kind: 'polity', id: seizureDefender },
      defender: { kind: 'polity', id: seizureAggressor },
      warGoals: [
        {
          kind: 'resolve_seizure',
          seizureProcessId,
          holdingId,
          aggressorPolityId: seizureAggressor,
          defenderPolityId: seizureDefender,
          requiredWarScore: 50,
        },
      ],
      targetWarScore: 50,
      startedWeek: s.absoluteWeek,
    })
    s.wars[war.id] = { ...s.wars[war.id]!, warScore: -50 }

    const next = runPeaceSettlementSystem(makeCtx(s))

    expect(next.state.wars[war.id]?.status).toBe('defender_won')
    expect(next.state.seizureProcesses[seizureProcessId]?.status).toBe('succeeded')
    const delta = defaultConfig.hostileActAttitudeDeltas.seizure_succeeded
    // 被押領側 (seizureDefender) 当主 → aggressor 統治家: seizure_succeeded の victim デルタのみ。
    expect(next.state.persons[defenderLeader]?.attitudes[`house:${aggressorHouseId}`]).toEqual({
      affection: delta.victimAffection,
      respect: delta.victimRespect,
    })
    // war_repelled が二重計上されていれば aggressor 当主側にも書き込みが発生する — それが無いことを確認。
    expect(
      next.state.persons[aggressorLeader]?.attitudes[`house:${defenderHouseId}`],
    ).toBeUndefined()
  })
})

describe('税率改定 WarGoal の event 描画 — 契約取消し出し分け (§6.69)', () => {
  // 非 root の change_contract_tax_rate goal を持つ War を組み立てて event helper を直接呼ぶ。
  //   契約取消し War (newRate が税率境界にクランプ) は CLI で稀かつ resist gate で更に弾かれ得るため、
  //   描画分岐は unit test で必ず踏ませる (eyeball では再現できない)。
  function setupTaxWar(newTaxRateToGrantor: number): {
    ctx: TickContext
    war: ReturnType<typeof createWar>
    goal: ChangeContractTaxRateWarGoal
  } {
    const world = freshWorld()
    const contract = Object.values(world.landContracts).find(
      (c) => c && c.holdingId !== undefined && c.parentContractId !== undefined,
    )!
    const holdingId = contract.holdingId!
    const grantee = contract.granteePolityId
    const attacker = Object.values(world.polities).find(
      (p) => p && p.active && (p.id as string) !== (grantee as string),
    )!.id
    const goal: ChangeContractTaxRateWarGoal = {
      kind: 'change_contract_tax_rate',
      holdingId,
      landContractId: contract.id,
      baseTaxRateToGrantor: contract.terms.taxRateToGrantor,
      newTaxRateToGrantor,
      requiredWarScore: 50,
    }
    const war = createWar(world, {
      attacker: { kind: 'polity', id: attacker },
      defender: { kind: 'polity', id: grantee },
      warGoals: [goal],
      targetWarScore: 50,
      startedWeek: world.absoluteWeek,
    })
    return { ctx: makeCtx(world), war, goal }
  }

  function declaredMessageKey(newRate: number): string | undefined {
    const { ctx, war } = setupTaxWar(newRate)
    const next = emitWarDeclared(ctx, war, 'contract_tax_revision')
    return next.events.find((e) => e.type === 'WAR_DECLARED')?.messageKey
  }

  function peaceMessageKey(newRate: number): string | undefined {
    const { ctx, war, goal } = setupTaxWar(newRate)
    const next = emitPeaceSettlementApplied(ctx, war, goal)
    return next.events.find((e) => e.type === 'PEACE_SETTLEMENT_APPLIED')?.messageKey
  }

  it('境界クランプ (max) の goal は宣戦布告を dissolve_contract で語る', () => {
    expect(declaredMessageKey(defaultConfig.taxRevisionMaxRate)).toBe(
      'war.declared.dissolve_contract',
    )
  })

  it('境界クランプ (min) の goal も dissolve_contract で語る', () => {
    expect(declaredMessageKey(defaultConfig.taxRevisionMinRate)).toBe(
      'war.declared.dissolve_contract',
    )
  })

  it('境界でない通常 goal は宣戦布告を change_tax で語る', () => {
    expect(declaredMessageKey(0.4)).toBe('war.declared.change_tax')
  })

  it('和平決着も境界クランプは dissolve_contract / 通常は change_tax', () => {
    expect(peaceMessageKey(defaultConfig.taxRevisionMaxRate)).toBe(
      'war.peace_settlement.dissolve_contract',
    )
    expect(peaceMessageKey(0.4)).toBe('war.peace_settlement.change_tax')
  })
})

describe('cleanupWarSystem (§9)', () => {
  it('retention 超過の terminal War を records / warIndex から削除する', () => {
    const world = freshWorld()
    const { holdingId, owner, other } = pickHoldingAndPolities(world)
    const war = createWar(world, {
      attacker: { kind: 'polity', id: other },
      defender: { kind: 'polity', id: owner },
      warGoals: [
        {
          kind: 'transfer_land_contract',
          holdingId,
          fromPolityId: owner,
          toPolityId: other,
          requiredWarScore: 60,
        },
      ],
      targetWarScore: 60,
      startedWeek: world.absoluteWeek - 600,
    })
    world.wars[war.id] = {
      ...world.wars[war.id]!,
      status: 'white_peace',
      endedWeek: world.absoluteWeek - defaultConfig.terminalWarRetentionWeeks,
    }
    expect(world.warIndex.byParticipant[`polity:${other as string}`]).toContain(war.id)

    const next = runCleanupWarSystem(makeCtx(world))
    expect(next.state.wars[war.id]).toBeUndefined()
    expect(next.state.warIndex.byParticipant[`polity:${other as string}`]).toBeUndefined()
  })

  it('retention 未満の terminal War は残す', () => {
    const world = freshWorld()
    const { holdingId, owner, other } = pickHoldingAndPolities(world)
    const war = createWar(world, {
      attacker: { kind: 'polity', id: other },
      defender: { kind: 'polity', id: owner },
      warGoals: [
        {
          kind: 'transfer_land_contract',
          holdingId,
          fromPolityId: owner,
          toPolityId: other,
          requiredWarScore: 60,
        },
      ],
      targetWarScore: 60,
      startedWeek: world.absoluteWeek - 10,
    })
    world.wars[war.id] = {
      ...world.wars[war.id]!,
      status: 'white_peace',
      endedWeek: world.absoluteWeek - 1,
    }

    const next = runCleanupWarSystem(makeCtx(world))
    expect(next.state.wars[war.id]).toBeDefined()
  })
})
