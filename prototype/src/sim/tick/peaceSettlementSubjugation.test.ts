import { describe, it, expect } from 'vitest'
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
import type { HoldingId, PolityId, ProvinceId, HouseId, PersonId } from '../types/ids'
import type { SubjugatePolityWarGoal } from '../types/war'
import { createWar } from '../mutations/warMutations'
import { getHoldingTerminalPolityId } from '../selectors/landContractSelectors'
import { runPeaceSettlementSystem } from './peaceSettlementSystem'

// v0.67 征服戦争 (Task 3): 和平決着の段階化 (奪取 / 部分割譲 / 白紙) のテスト。
//   fixture パターンは warLifecycle.test.ts の setupTransferableHolding / withRulingHouseLeader を踏襲。

function makeCtx(world: WorldState, seed = 'subjugation'): TickContext {
  const config = { ...defaultConfig, winChanceWarGateEnabled: false }
  return createTickContext({ state: world, rng: createRng(seed), config })
}

function withRulingHouseLeader(
  state: WorldState,
  houseId: HouseId,
  leaderId: PersonId,
): WorldState {
  let s = withPerson(state, leaderId, { houseId })
  s = withHouseLeader(s, houseId, leaderId)
  return s
}

function subjugationGoal(
  targetPolityId: PolityId,
  attackerPolityId: PolityId,
  requiredWarScore = defaultConfig.defaultSubjugationWarScore,
): SubjugatePolityWarGoal {
  return { kind: 'subjugate_polity', targetPolityId, attackerPolityId, requiredWarScore }
}

// rank 互換 (attacker rank 2 < target rank 3) な 2 polity。target が 2 province (holding 各 1)
// を保有する (部分割譲 count=2 用)。
function setupSubjugationWorld(): {
  world: WorldState
  attacker: PolityId
  target: PolityId
  attackerHouseId: HouseId
  targetHouseId: HouseId
  attackerLeader: PersonId
  targetLeader: PersonId
  holdingId1: HoldingId
  holdingId2: HoldingId
} {
  const pAtt = 'pr-sub-att' as ProvinceId
  const pTgt1 = 'pr-sub-tgt-1' as ProvinceId
  const pTgt2 = 'pr-sub-tgt-2' as ProvinceId
  const attacker = 'c-sub-att' as PolityId
  const target = 'c-sub-tgt' as PolityId
  const attackerHouseId = 'h-sub-att' as HouseId
  const targetHouseId = 'h-sub-tgt' as HouseId
  const attackerLeader = 'pe-sub-att-leader' as PersonId
  const targetLeader = 'pe-sub-tgt-leader' as PersonId

  let s = makeEmptyV016State()
  s = withProvince(s, pAtt, { neighbors: [pTgt1, pTgt2] })
  s = withProvince(s, pTgt1, { neighbors: [pAtt] })
  s = withProvince(s, pTgt2, { neighbors: [pAtt] })
  s = withHouse(s, attackerHouseId, { seatProvinceId: pAtt, wealth: 200 })
  s = withHouse(s, targetHouseId, { seatProvinceId: pTgt1, wealth: 50 })
  s = withPolity(s, attacker, { rank: 2, treasury: 2000, capitalProvinceId: pAtt })
  s = withPolity(s, target, { rank: 3, treasury: 500, capitalProvinceId: pTgt1 })
  s = bindProvinceToHouseViaPolity(s, pAtt, attacker, attackerHouseId)
  s = bindProvinceToHouseViaPolity(s, pTgt1, target, targetHouseId)
  s = bindProvinceToHouseViaPolity(s, pTgt2, target, targetHouseId)
  s = withRulingHouseLeader(s, attackerHouseId, attackerLeader)
  s = withRulingHouseLeader(s, targetHouseId, targetLeader)

  const holdingId1 = s.provinces[pTgt1]?.holdingIds[0]
  const holdingId2 = s.provinces[pTgt2]?.holdingIds[0]
  if (!holdingId1 || !holdingId2) throw new Error('setupSubjugationWorld: missing holdings')

  return {
    world: s,
    attacker,
    target,
    attackerHouseId,
    targetHouseId,
    attackerLeader,
    targetLeader,
    holdingId1,
    holdingId2,
  }
}

// target が 1 holding のみ保有する版 (「移転可能 holding が 1 件のみ」テスト用)。
function setupSubjugationWorldSingleHolding(): {
  world: WorldState
  attacker: PolityId
  target: PolityId
  attackerHouseId: HouseId
  targetHouseId: HouseId
  attackerLeader: PersonId
  targetLeader: PersonId
  holdingId: HoldingId
} {
  const pAtt = 'pr-subs-att' as ProvinceId
  const pTgt = 'pr-subs-tgt' as ProvinceId
  const attacker = 'c-subs-att' as PolityId
  const target = 'c-subs-tgt' as PolityId
  const attackerHouseId = 'h-subs-att' as HouseId
  const targetHouseId = 'h-subs-tgt' as HouseId
  const attackerLeader = 'pe-subs-att-leader' as PersonId
  const targetLeader = 'pe-subs-tgt-leader' as PersonId

  let s = makeEmptyV016State()
  s = withProvince(s, pAtt, { neighbors: [pTgt] })
  s = withProvince(s, pTgt, { neighbors: [pAtt] })
  s = withHouse(s, attackerHouseId, { seatProvinceId: pAtt, wealth: 200 })
  s = withHouse(s, targetHouseId, { seatProvinceId: pTgt, wealth: 50 })
  s = withPolity(s, attacker, { rank: 2, treasury: 2000, capitalProvinceId: pAtt })
  s = withPolity(s, target, { rank: 3, treasury: 500, capitalProvinceId: pTgt })
  s = bindProvinceToHouseViaPolity(s, pAtt, attacker, attackerHouseId)
  s = bindProvinceToHouseViaPolity(s, pTgt, target, targetHouseId)
  s = withRulingHouseLeader(s, attackerHouseId, attackerLeader)
  s = withRulingHouseLeader(s, targetHouseId, targetLeader)

  const holdingId = s.provinces[pTgt]?.holdingIds[0]
  if (!holdingId) throw new Error('setupSubjugationWorldSingleHolding: missing holding')

  return {
    world: s,
    attacker,
    target,
    attackerHouseId,
    targetHouseId,
    attackerLeader,
    targetLeader,
    holdingId,
  }
}

describe('PeaceSettlementSystem — subjugate_polity 決着の段階化 (v0.67 Task 3)', () => {
  it('圧勝 (warScore >= target): ownerHouse が差し替わり POLITY_CAPTURED(war_victory) が emit され、旧統治家当主に polity_captured デルタのみ入る', () => {
    const { world, attacker, target, attackerHouseId, targetHouseId, targetLeader } =
      setupSubjugationWorld()
    const war = createWar(world, {
      attacker: { kind: 'polity', id: attacker },
      defender: { kind: 'polity', id: target },
      warGoals: [subjugationGoal(target, attacker, 30)],
      targetWarScore: 30,
      startedWeek: world.absoluteWeek,
    })
    world.wars[war.id] = { ...world.wars[war.id]!, warScore: 30 }

    const next = runPeaceSettlementSystem(makeCtx(world))

    expect(next.state.wars[war.id]?.status).toBe('attacker_won')
    expect(next.state.polities[target]?.ownerHouseId).toBe(attackerHouseId)

    const capturedEvent = next.events.find((e) => e.type === 'POLITY_CAPTURED')
    expect(capturedEvent).toBeDefined()
    expect(capturedEvent?.messageKey).toBe('polity.captured.war')
    // 新旧統治家の house nameParam が messageParams に入る (旧 = applyPolityCapture の
    // oldOwnerHouseId 由来。capture 適用後の state からは逆引きできない情報)。
    const targetHouse = world.houses[targetHouseId]!
    const attackerHouse = world.houses[attackerHouseId]!
    expect(capturedEvent?.messageParams.oldHouse).toEqual({
      kind: 'name',
      category: 'house',
      key: targetHouse.nameKey,
    })
    expect(capturedEvent?.messageParams.newHouse).toEqual({
      kind: 'name',
      category: 'house',
      key: attackerHouse.nameKey,
    })
    expect(capturedEvent?.entityRefs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: 'house', id: targetHouseId, role: 'old_house' }),
        expect.objectContaining({ kind: 'house', id: attackerHouseId, role: 'new_house' }),
      ]),
    )

    // 旧統治家 (targetHouseId) 当主に polity_captured デルタのみが入る (二重計上禁止)。
    const delta = defaultConfig.hostileActAttitudeDeltas.polity_captured
    expect(next.state.persons[targetLeader]?.attitudes[`house:${attackerHouseId}`]).toEqual({
      affection: delta.victimAffection,
      respect: delta.victimRespect,
    })
    // war_defeated / war_territory_lost 系の追加デルタが二重計上されていないこと:
    // house: キーは polity_captured の書き込み対象 1 件だけであり、値も上の toEqual で
    // 単一デルタと一致することを確認済み (二重書き込みなら affection がさらにずれる)。
    expect(
      Object.keys(next.state.persons[targetLeader]?.attitudes ?? {}).filter((k) =>
        k.startsWith('house:'),
      ),
    ).toEqual([`house:${attackerHouseId}`])
  })

  it('圧勝だが勝者家当主が死亡: applyPolityCapture が失敗し白紙和平に退化、attitude は書き込まれない', () => {
    const {
      world,
      attacker,
      target,
      attackerHouseId,
      targetHouseId,
      attackerLeader,
      targetLeader,
    } = setupSubjugationWorld()
    // 勝者 (attacker) 家当主を死亡させる。
    world.persons[attackerLeader] = { ...world.persons[attackerLeader]!, alive: false }
    world.livingPersonIds = world.livingPersonIds.filter((id) => id !== attackerLeader)

    const war = createWar(world, {
      attacker: { kind: 'polity', id: attacker },
      defender: { kind: 'polity', id: target },
      warGoals: [subjugationGoal(target, attacker, 30)],
      targetWarScore: 30,
      startedWeek: world.absoluteWeek,
    })
    world.wars[war.id] = { ...world.wars[war.id]!, warScore: 30 }

    const next = runPeaceSettlementSystem(makeCtx(world))

    expect(next.state.wars[war.id]?.status).toBe('white_peace')
    expect(next.state.polities[target]?.ownerHouseId).toBe(targetHouseId)
    expect(next.state.persons[targetLeader]?.attitudes[`house:${attackerHouseId}`]).toBeUndefined()
    expect(next.events.some((e) => e.type === 'POLITY_CAPTURED')).toBe(false)
  })

  it('期限切れ + warScore 24: holding 2 件が勝者に移転し、各 holding に war_loss Claim、war_territory_lost が 1 回だけ記録される', () => {
    const { world, attacker, target, attackerHouseId, targetLeader, holdingId1, holdingId2 } =
      setupSubjugationWorld()
    const war = createWar(world, {
      attacker: { kind: 'polity', id: attacker },
      defender: { kind: 'polity', id: target },
      warGoals: [subjugationGoal(target, attacker, 30)],
      targetWarScore: 30,
      startedWeek: world.absoluteWeek - defaultConfig.maxWarDurationWeeks,
    })
    world.wars[war.id] = { ...world.wars[war.id]!, warScore: 24 }

    const next = runPeaceSettlementSystem(makeCtx(world))

    expect(next.state.wars[war.id]?.status).toBe('attacker_won')
    expect(getHoldingTerminalPolityId(next.state, holdingId1)).toBe(attacker)
    expect(getHoldingTerminalPolityId(next.state, holdingId2)).toBe(attacker)

    for (const holdingId of [holdingId1, holdingId2]) {
      const claims = (next.state.claimIndex.byHolding[holdingId as string] ?? []).map(
        (id) => next.state.claims[id],
      )
      expect(
        claims.some(
          (c) => c && c.origin.kind === 'war_loss' && (c.claimantPolityId as string) === target,
        ),
      ).toBe(true)
    }

    // war_territory_lost は War 全体で 1 回だけ (holding ごとに重ねない)。
    const delta = defaultConfig.hostileActAttitudeDeltas.war_territory_lost
    expect(next.state.persons[targetLeader]?.attitudes[`house:${attackerHouseId}`]).toEqual({
      affection: delta.victimAffection,
      respect: delta.victimRespect,
    })
  })

  it('期限切れ + warScore 24 だが移転可能 holding が 1 件のみ: 1 件だけ移転して attacker_won', () => {
    const { world, attacker, target, holdingId } = setupSubjugationWorldSingleHolding()
    const war = createWar(world, {
      attacker: { kind: 'polity', id: attacker },
      defender: { kind: 'polity', id: target },
      warGoals: [subjugationGoal(target, attacker, 30)],
      targetWarScore: 30,
      startedWeek: world.absoluteWeek - defaultConfig.maxWarDurationWeeks,
    })
    world.wars[war.id] = { ...world.wars[war.id]!, warScore: 24 }

    const next = runPeaceSettlementSystem(makeCtx(world))

    expect(next.state.wars[war.id]?.status).toBe('attacker_won')
    expect(getHoldingTerminalPolityId(next.state, holdingId)).toBe(attacker)
    const claims = (next.state.claimIndex.byHolding[holdingId as string] ?? []).map(
      (id) => next.state.claims[id],
    )
    expect(claims.filter((c) => c && c.origin.kind === 'war_loss')).toHaveLength(1)
  })

  it('期限切れ + warScore 11 (< floor 12): 白紙和平', () => {
    const { world, attacker, target, holdingId1, holdingId2 } = setupSubjugationWorld()
    const war = createWar(world, {
      attacker: { kind: 'polity', id: attacker },
      defender: { kind: 'polity', id: target },
      warGoals: [subjugationGoal(target, attacker, 30)],
      targetWarScore: 30,
      startedWeek: world.absoluteWeek - defaultConfig.maxWarDurationWeeks,
    })
    world.wars[war.id] = { ...world.wars[war.id]!, warScore: 11 }

    const next = runPeaceSettlementSystem(makeCtx(world))

    expect(next.state.wars[war.id]?.status).toBe('white_peace')
    expect(getHoldingTerminalPolityId(next.state, holdingId1)).toBe(target)
    expect(getHoldingTerminalPolityId(next.state, holdingId2)).toBe(target)
  })

  it('warScore <= -targetWarScore: 既存の settleDefenderWon 経路 (war_repelled 記録) に合流する', () => {
    const {
      world,
      attacker,
      target,
      attackerHouseId,
      targetHouseId,
      attackerLeader,
      targetLeader,
    } = setupSubjugationWorld()
    const war = createWar(world, {
      attacker: { kind: 'polity', id: attacker },
      defender: { kind: 'polity', id: target },
      warGoals: [subjugationGoal(target, attacker, 30)],
      targetWarScore: 30,
      startedWeek: world.absoluteWeek,
    })
    world.wars[war.id] = { ...world.wars[war.id]!, warScore: -30 }

    const next = runPeaceSettlementSystem(makeCtx(world))

    expect(next.state.wars[war.id]?.status).toBe('defender_won')
    expect(next.state.polities[target]?.ownerHouseId).toBe(targetHouseId)
    // recordWarOutcomeHostility: war の attacker=攻撃側=aggressor / defender=防御側=victim
    // (「repelled」= 防御側が守り切った、でも HostileActInput の victim は war.defender 側)。
    const delta = defaultConfig.hostileActAttitudeDeltas.war_repelled
    expect(next.state.persons[targetLeader]?.attitudes[`house:${attackerHouseId}`]).toEqual({
      affection: delta.victimAffection,
      respect: delta.victimRespect,
    })
    expect(next.state.persons[attackerLeader]?.attitudes[`house:${targetHouseId}`]).toEqual({
      affection: 0,
      respect: delta.aggressorRespect,
    })
  })
})
