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
import { createChildLandContract } from '../mutations/landContractMutations'
import { createRng } from '../rng/rng'
import { defaultConfig } from '../config/defaultConfig'
import { createTickContext, type TickContext } from './context'
import type { WorldState } from '../types/world'
import type { DiplomaticPlay, DiplomaticOffer } from '../types/diplomaticPlay'
import type {
  HoldingId,
  PolityId,
  ProvinceId,
  HouseId,
  DiplomaticPlayId,
  DiplomaticOfferId,
  PersonId,
  LandContractId,
} from '../types/ids'
import { progressContractTaxRevision } from './diplomaticPlayLandTax'

// v0.66 関係性レイヤー (dbd6d77): progressContractTaxRevision の demand_conceded 書き込みを検証する。
// evaluateOffer は RNG を使わない純粋なスコア式なので、taxRevisionPressureFactor/ResistFactor/
// ProvinceValueFactor を 0 に潰して rateImbalance 項 (常に正: baseTaxRateToGrantor=0 →
// (0.5 - 0) * taxRevisionRateImbalanceFactor(50) = 25) だけで確実に accept させる。
function makeCtx(world: WorldState, seed = 'diplomatic-play-land-tax'): TickContext {
  const config = {
    ...defaultConfig,
    taxRevisionPressureFactor: 0,
    taxRevisionResistFactor: 0,
    taxRevisionProvinceValueFactor: 0,
  }
  return createTickContext({ state: world, rng: createRng(seed), config })
}

// initiator/defender 双方に統治家+当主を持つ contract_tax_revision fixture。
// defender の holding には initiator から taxRateToGrantor=0 で授けられている。
function setupTaxRevisionFixture(): {
  world: WorldState
  initiator: PolityId
  defender: PolityId
  initiatorHouseId: HouseId
  defenderHouseId: HouseId
  initiatorLeader: PersonId
  defenderLeader: PersonId
  holdingId: HoldingId
  landContractId: LandContractId
} {
  let s = makeEmptyV016State()
  const pInit = 'pr-tax-init' as ProvinceId
  const pDef = 'pr-tax-def' as ProvinceId
  const initiator = 'c-tax-init' as PolityId
  const defender = 'c-tax-def' as PolityId
  const initiatorHouseId = 'h-tax-init' as HouseId
  const defenderHouseId = 'h-tax-def' as HouseId
  s = withProvince(s, pInit, { neighbors: [pDef] })
  s = withProvince(s, pDef, { neighbors: [pInit] })
  s = withHouse(s, initiatorHouseId, { seatProvinceId: pInit, wealth: 200 })
  s = withHouse(s, defenderHouseId, { seatProvinceId: pDef, wealth: 50 })
  s = withPolity(s, initiator, { rank: 2, treasury: 2000, capitalProvinceId: pInit })
  s = withPolity(s, defender, { rank: 3, treasury: 500, capitalProvinceId: pDef })
  s = bindProvinceToHouseViaPolity(s, pInit, initiator, initiatorHouseId)
  // 税率改定は契約の当事者どうしでしか成り立たないので、initiator から defender へ授けた土地にする。
  s = bindProvinceToHouseViaPolity(s, pDef, initiator, initiatorHouseId)
  s = {
    ...s,
    polities: {
      ...s.polities,
      [defender]: { ...s.polities[defender]!, ownerHouseId: defenderHouseId },
    },
    polityIndex: { byOwnerHouse: { ...s.polityIndex.byOwnerHouse, [defenderHouseId]: [defender] } },
  }
  const holdingId = s.provinces[pDef]?.holdingIds[0]
  if (!holdingId) throw new Error('no holding in defender province')
  const parentContractId = s.landContractIndex.byHolding[holdingId]?.[0]
  if (!parentContractId) throw new Error('no root contract for the holding')
  const child = createChildLandContract(s, {
    provinceId: pDef,
    parentContractId,
    granteePolityId: defender,
    taxRateToGrantor: 0,
    holdingId,
  })
  s = child.state
  const landContractId = child.contractId

  const initiatorLeader = 'pe-tax-init-leader' as PersonId
  const defenderLeader = 'pe-tax-def-leader' as PersonId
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
    holdingId,
    landContractId,
  }
}

function makeBasePlay(
  initiator: PolityId,
  defender: PolityId,
  holdingId: HoldingId,
  landContractId: LandContractId,
  absoluteWeek: number,
): DiplomaticPlay {
  return {
    id: 'dp-tax-1' as DiplomaticPlayId,
    kind: 'contract_tax_revision',
    initiator: { kind: 'polity', id: initiator },
    target: { kind: 'polity', id: defender },
    issue: {
      kind: 'contract_tax_revision',
      holdingId,
      landContractId,
      baseTaxRateToGrantor: 0,
      desiredTaxRateToGrantor: 0.2,
      direction: 'increase',
    },
    status: 'active',
    startedWeek: absoluteWeek,
    deadlineWeek: absoluteWeek + 48,
    progress: 10,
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

describe('progressContractTaxRevision hostile-act writeback (v0.66)', () => {
  it('change_contract_tax_rate offer が demands_met で settle すると demand_conceded デルタが書き込まれる', () => {
    const {
      world,
      initiator,
      defender,
      initiatorHouseId,
      defenderLeader,
      holdingId,
      landContractId,
    } = setupTaxRevisionFixture()

    const offerId = 'do-tax-1' as DiplomaticOfferId
    const offer: DiplomaticOffer = {
      id: offerId,
      playId: 'dp-tax-1' as DiplomaticPlayId,
      proposedBy: { kind: 'polity', id: initiator },
      demands: [
        {
          kind: 'change_contract_tax_rate',
          holdingId,
          landContractId,
          newTaxRateToGrantor: 0.2,
        },
      ],
      status: 'pending',
      createdWeek: world.absoluteWeek,
      reasonIds: [],
    }
    const play = {
      ...makeBasePlay(initiator, defender, holdingId, landContractId, world.absoluteWeek),
      currentOfferId: offerId,
    }
    const w: WorldState = {
      ...world,
      diplomaticPlays: { ...world.diplomaticPlays, [play.id]: play },
      diplomaticOffers: { ...world.diplomaticOffers, [offerId]: offer },
    }

    const next = progressContractTaxRevision(makeCtx(w), play)

    expect(next.state.diplomaticPlays[play.id]?.status).toBe('settled')
    expect(next.state.diplomaticPlays[play.id]?.terminalOutcome).toBe('demands_met')
    const delta = defaultConfig.hostileActAttitudeDeltas.demand_conceded
    // 被害側 (defender) 当主 → 要求側 (initiator) 統治家: victim デルタ (aggressorRespect=0 で単方向)。
    expect(next.state.persons[defenderLeader]?.attitudes[`house:${initiatorHouseId}`]).toEqual({
      affection: delta.victimAffection,
      respect: delta.victimRespect,
    })
  })

  it('status_quo offer で settle した場合は demand_conceded を書き込まない', () => {
    const {
      world,
      initiator,
      defender,
      initiatorHouseId,
      defenderLeader,
      holdingId,
      landContractId,
    } = setupTaxRevisionFixture()

    const offerId = 'do-tax-2' as DiplomaticOfferId
    const offer: DiplomaticOffer = {
      id: offerId,
      playId: 'dp-tax-1' as DiplomaticPlayId,
      proposedBy: { kind: 'polity', id: defender },
      demands: [{ kind: 'status_quo' }],
      status: 'pending',
      createdWeek: world.absoluteWeek,
      reasonIds: [],
    }
    const play = {
      ...makeBasePlay(initiator, defender, holdingId, landContractId, world.absoluteWeek),
      currentOfferId: offerId,
    }
    const w: WorldState = {
      ...world,
      diplomaticPlays: { ...world.diplomaticPlays, [play.id]: play },
      diplomaticOffers: { ...world.diplomaticOffers, [offerId]: offer },
    }

    const next = progressContractTaxRevision(makeCtx(w), play)

    expect(next.state.diplomaticPlays[play.id]?.status).toBe('settled')
    expect(next.state.diplomaticPlays[play.id]?.terminalOutcome).toBe('status_quo')
    expect(
      next.state.persons[defenderLeader]?.attitudes[`house:${initiatorHouseId}`],
    ).toBeUndefined()
    expect(next.events.some((e) => e.type === 'RELATION_BECAME_HOSTILE')).toBe(false)
    expect(next.events.some((e) => e.type === 'RELATION_BECAME_FEUD')).toBe(false)
  })
})
