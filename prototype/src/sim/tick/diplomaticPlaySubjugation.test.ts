import { describe, it, expect } from 'vitest'
import {
  makeEmptyV016State,
  withProvince,
  withPolity,
  withHouse,
  withPerson,
  withHouseLeader,
} from '../testFixtures'
import { createRng } from '../rng/rng'
import { defaultConfig } from '../config/defaultConfig'
import { createTickContext, type TickContext } from './context'
import type { WorldState } from '../types/world'
import type { DiplomaticPlay, DiplomaticOffer } from '../types/diplomaticPlay'
import type {
  PolityId,
  ProvinceId,
  HouseId,
  DiplomaticPlayId,
  DiplomaticOfferId,
  PersonId,
} from '../types/ids'
import { progressSubjugation } from './diplomaticPlaySubjugation'
import { runWarCreationSystem } from './warCreationSystem'
import { cancelOrphanedPlays } from './diplomaticPlaySystem'

// v0.67 征服戦争 (Task 5): 外交劇の進行 (城下の盟) と開戦配線のテスト。
// fixture パターンは peaceSettlementSubjugation.test.ts / seizureProcessSystem.test.ts を踏襲する。
//
// 軍事力は adminPower * polityAdminMilitaryFactor (0.3) だけで制御する。rank=2 なので
// institutionalPowerFloorByRank は 0。house は province を持たない (manpower base 0) ため
// levy/mercenary power は常に 0 — house 由来の寄与を気にせず adminPower だけで戦力比を作れる。
function setupSubjugationOfferWorld(
  attackerAdminPower: number,
  defenderAdminPower: number,
): {
  world: WorldState
  initiator: PolityId
  defender: PolityId
  initiatorHouseId: HouseId
  defenderHouseId: HouseId
  initiatorLeader: PersonId
  defenderLeader: PersonId
} {
  const pInit = 'pr-sub-off-init' as ProvinceId
  const pDef = 'pr-sub-off-def' as ProvinceId
  const initiator = 'c-sub-off-init' as PolityId
  const defender = 'c-sub-off-def' as PolityId
  const initiatorHouseId = 'h-sub-off-init' as HouseId
  const defenderHouseId = 'h-sub-off-def' as HouseId
  const initiatorLeader = 'pe-sub-off-init-leader' as PersonId
  const defenderLeader = 'pe-sub-off-def-leader' as PersonId

  let s = makeEmptyV016State()
  s = withProvince(s, pInit)
  s = withProvince(s, pDef)
  s = withHouse(s, initiatorHouseId, { seatProvinceId: pInit })
  s = withHouse(s, defenderHouseId, { seatProvinceId: pDef })
  s = withPolity(s, initiator, {
    rank: 2,
    capitalProvinceId: pInit,
    adminPower: attackerAdminPower,
    ownerHouseId: initiatorHouseId,
  })
  s = withPolity(s, defender, {
    rank: 2,
    capitalProvinceId: pDef,
    adminPower: defenderAdminPower,
    ownerHouseId: defenderHouseId,
  })
  s = withPerson(s, initiatorLeader, { houseId: initiatorHouseId })
  s = withHouseLeader(s, initiatorHouseId, initiatorLeader)
  s = withPerson(s, defenderLeader, { houseId: defenderHouseId })
  s = withHouseLeader(s, defenderHouseId, defenderLeader)

  return {
    world: s,
    initiator,
    defender,
    initiatorHouseId,
    defenderHouseId,
    initiatorLeader,
    defenderLeader,
  }
}

function makeSubjugationPlay(
  initiator: PolityId,
  defender: PolityId,
  absoluteWeek: number,
  overrides: Partial<DiplomaticPlay> = {},
): DiplomaticPlay {
  return {
    id: 'dp-sub-1' as DiplomaticPlayId,
    kind: 'subjugation',
    initiator: { kind: 'polity', id: initiator },
    target: { kind: 'polity', id: defender },
    issue: { kind: 'subjugation', targetPolityId: defender },
    status: 'active',
    startedWeek: absoluteWeek,
    deadlineWeek: absoluteWeek + 72,
    progress: 0,
    tension: 15,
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
    ...overrides,
  }
}

function makeSubmitOffer(
  id: DiplomaticOfferId,
  playId: DiplomaticPlayId,
  proposedBy: PolityId,
  targetPolityId: PolityId,
  winnerPolityId: PolityId,
  createdWeek: number,
): DiplomaticOffer {
  return {
    id,
    playId,
    proposedBy: { kind: 'polity', id: proposedBy },
    demands: [{ kind: 'submit_polity', targetPolityId, winnerPolityId }],
    status: 'pending',
    createdWeek,
    reasonIds: [],
  }
}

function makeCtx(
  world: WorldState,
  overrides = {},
  seed = 'diplomatic-play-subjugation',
): TickContext {
  const config = { ...defaultConfig, ...overrides }
  return createTickContext({ state: world, rng: createRng(seed), config })
}

describe('progressSubjugation (v0.67 Task 5: 城下の盟)', () => {
  it('戦力比 3 倍以上: 受諾され ownerHouse が差し替わり POLITY_CAPTURED(submission) が emit される。demand_conceded は記録しない', () => {
    const { world, initiator, defender, initiatorHouseId, defenderHouseId, defenderLeader } =
      setupSubjugationOfferWorld(300, 100) // power 90 vs 30 = 3.0x

    const offerId = 'do-sub-1' as DiplomaticOfferId
    const offer = makeSubmitOffer(
      offerId,
      'dp-sub-1' as DiplomaticPlayId,
      initiator,
      defender,
      initiator,
      world.absoluteWeek,
    )
    const play = {
      ...makeSubjugationPlay(initiator, defender, world.absoluteWeek),
      currentOfferId: offerId,
    }
    const w: WorldState = {
      ...world,
      diplomaticPlays: { ...world.diplomaticPlays, [play.id]: play },
      diplomaticOffers: { ...world.diplomaticOffers, [offerId]: offer },
    }

    const next = progressSubjugation(makeCtx(w), play)

    expect(next.state.diplomaticPlays[play.id]?.status).toBe('settled')
    expect(next.state.diplomaticPlays[play.id]?.terminalOutcome).toBe('demands_met')
    expect(next.state.polities[defender]?.ownerHouseId).toBe(initiatorHouseId)

    const capturedEvent = next.events.find((e) => e.type === 'POLITY_CAPTURED')
    expect(capturedEvent).toBeDefined()
    expect(capturedEvent?.messageKey).toBe('polity.captured.submission')

    // 旧統治家 (defenderHouseId) 当主に polity_captured デルタのみが入る (demand_conceded は二重計上禁止)。
    const delta = defaultConfig.hostileActAttitudeDeltas.polity_captured
    expect(next.state.persons[defenderLeader]?.attitudes[`house:${initiatorHouseId}`]).toEqual({
      affection: delta.victimAffection,
      respect: delta.victimRespect,
    })
    expect(
      Object.keys(next.state.persons[defenderLeader]?.attitudes ?? {}).filter((k) =>
        k.startsWith('house:'),
      ),
    ).toEqual([`house:${initiatorHouseId}`])
    void defenderHouseId
  })

  it('畏怖減衰: 戦力比 2.2 倍だが defender 当主の respect >= 40 なら実効比 2.0 (=3.0×0.67) に減衰し受諾される', () => {
    const { world, initiator, defender, initiatorHouseId, defenderHouseId, defenderLeader } =
      setupSubjugationOfferWorld(220, 100) // power 66 vs 30 = 2.2x
    let w: WorldState = world
    w = {
      ...w,
      persons: {
        ...w.persons,
        [defenderLeader]: {
          ...w.persons[defenderLeader]!,
          attitudes: { [`house:${initiatorHouseId}`]: { affection: 0, respect: 50 } },
        },
      },
    }

    const offerId = 'do-sub-2' as DiplomaticOfferId
    const offer = makeSubmitOffer(
      offerId,
      'dp-sub-1' as DiplomaticPlayId,
      initiator,
      defender,
      initiator,
      w.absoluteWeek,
    )
    const play = {
      ...makeSubjugationPlay(initiator, defender, w.absoluteWeek),
      currentOfferId: offerId,
    }
    w = {
      ...w,
      diplomaticPlays: { ...w.diplomaticPlays, [play.id]: play },
      diplomaticOffers: { ...w.diplomaticOffers, [offerId]: offer },
    }

    const next = progressSubjugation(makeCtx(w), play)

    expect(next.state.diplomaticPlays[play.id]?.status).toBe('settled')
    expect(next.state.diplomaticPlays[play.id]?.terminalOutcome).toBe('demands_met')
    expect(next.state.polities[defender]?.ownerHouseId).toBe(initiatorHouseId)
    void defenderHouseId
  })

  it('拒否: 戦力比 1.5 倍では屈服せず offer が rejected になり tension が上がる', () => {
    const { world, initiator, defender } = setupSubjugationOfferWorld(150, 100) // power 45 vs 30 = 1.5x

    const offerId = 'do-sub-3' as DiplomaticOfferId
    const offer = makeSubmitOffer(
      offerId,
      'dp-sub-1' as DiplomaticPlayId,
      initiator,
      defender,
      initiator,
      world.absoluteWeek,
    )
    const play = {
      ...makeSubjugationPlay(initiator, defender, world.absoluteWeek, { tension: 10 }),
      currentOfferId: offerId,
    }
    const w: WorldState = {
      ...world,
      diplomaticPlays: { ...world.diplomaticPlays, [play.id]: play },
      diplomaticOffers: { ...world.diplomaticOffers, [offerId]: offer },
    }

    const next = progressSubjugation(makeCtx(w), play)

    expect(next.state.diplomaticPlays[play.id]?.status).toBe('active')
    expect(next.state.diplomaticOffers[offerId]?.status).toBe('rejected')
    expect(next.state.polities[defender]?.ownerHouseId).toBe(w.polities[defender]?.ownerHouseId)
    expect(next.state.diplomaticPlays[play.id]!.tension).toBeGreaterThan(play.tension)
  })

  it('escalation: tension が閾値到達すると escalated になり、warCreationSystem が subjugate_polity goal の War を作る (winChance ゲート通過)', () => {
    const { world, initiator, defender } = setupSubjugationOfferWorld(1000, 100) // power 300 vs 30, winChance ~0.91

    const play = makeSubjugationPlay(initiator, defender, world.absoluteWeek, { tension: 39 })
    const w: WorldState = {
      ...world,
      diplomaticPlays: { ...world.diplomaticPlays, [play.id]: play },
    }

    const ctx0 = makeCtx(w, { personAbilityEffectsEnabled: false })
    const ctx1 = progressSubjugation(ctx0, play)

    expect(ctx1.state.diplomaticPlays[play.id]?.status).toBe('escalated')
    expect(ctx1.events.some((e) => e.type === 'DIPLOMATIC_PLAY_ESCALATED')).toBe(true)

    const ctx2 = runWarCreationSystem(ctx1)

    expect(ctx2.state.diplomaticPlays[play.id]?.status).toBe('resolved_by_conflict')
    expect(ctx2.state.diplomaticPlays[play.id]?.terminalOutcome).toBe('escalated_to_war')

    const wars = Object.values(ctx2.state.wars)
    const war = wars.find((wr) => wr?.warGoals.some((g) => g.kind === 'subjugate_polity'))
    expect(war).toBeDefined()
    expect(war?.status).toBe('active')
    const goal = war?.warGoals.find((g) => g.kind === 'subjugate_polity')
    expect(goal).toMatchObject({
      kind: 'subjugate_polity',
      targetPolityId: defender,
      attackerPolityId: initiator,
      requiredWarScore: defaultConfig.defaultSubjugationWarScore,
    })
    expect(war?.targetWarScore).toBe(defaultConfig.defaultSubjugationWarScore)
    expect(ctx2.events.some((e) => e.type === 'WAR_DECLARED')).toBe(true)
  })

  it('標的消滅: 対象 polity が inactive 化した subjugation play は cancelOrphanedPlays が voided にする', () => {
    const { world, initiator, defender } = setupSubjugationOfferWorld(300, 100)
    const play = makeSubjugationPlay(initiator, defender, world.absoluteWeek)
    let w: WorldState = {
      ...world,
      diplomaticPlays: { ...world.diplomaticPlays, [play.id]: play },
    }
    w = {
      ...w,
      polities: { ...w.polities, [defender]: { ...w.polities[defender]!, active: false } },
    }

    const next = cancelOrphanedPlays(makeCtx(w))

    expect(next.state.diplomaticPlays[play.id]?.status).toBe('cancelled')
    expect(next.state.diplomaticPlays[play.id]?.terminalOutcome).toBe('voided')
  })
})
