import { describe, expect, it } from 'vitest'
import {
  createMerchantCompanyMut,
  createMerchantCompanyEstablishmentMut,
  createMerchantCompanyShareMut,
  dissolveMerchantCompaniesOfHouseMut,
} from './merchantMutations'
import {
  makeEmptyV016State,
  withHouse,
  withPerson,
  withPolity,
  withProvince,
} from '../testFixtures'
import {
  createHouseId,
  createMerchantCompanyId,
  createPersonId,
  createPolityId,
  createProvinceId,
} from '../types/ids'
import type { HoldingId } from '../types/ids'

// v0.69: 所有家の断絶で商会が解散するとき、treasury が消えずに清算されること。
describe('dissolveMerchantCompaniesOfHouseMut — treasury の清算', () => {
  const houseId = createHouseId('dh', 0)
  const polityId = createPolityId('c', 0)
  const living1 = createPersonId('pe', 1)
  const living2 = createPersonId('pe', 2)
  const dead = createPersonId('pe', 3)

  function fixture(treasury: number, options: { holdersAlive: boolean; polityActive?: boolean }) {
    let state = makeEmptyV016State()
    state = withProvince(state, createProvinceId('p', 0))
    const holdingId = Object.keys(state.holdings)[0] as HoldingId
    state = withHouse(state, houseId)
    state = withPerson(state, living1, { houseId, wealth: 10, alive: options.holdersAlive })
    state = withPerson(state, living2, { houseId, wealth: 0, alive: options.holdersAlive })
    state = withPerson(state, dead, { houseId, wealth: 0, alive: false })
    state = withPolity(state, polityId, { treasury: 50, active: options.polityActive ?? true })
    state = {
      ...state,
      holdingTerminalPolityCache: { ...state.holdingTerminalPolityCache, [holdingId]: polityId },
    }
    const hq = createMerchantCompanyEstablishmentMut(state, {
      companyId: createMerchantCompanyId(state.nextMerchantCompanyId),
      holdingId,
      kind: 'headquarters',
      level: 1,
      createdWeek: 0,
    })
    const company = createMerchantCompanyMut(state, {
      nameKey: 'mc',
      ownerHouseId: houseId,
      treasury,
      createdWeek: 0,
      headquartersEstablishmentId: hq.id,
    })
    for (const [holderPersonId, rawPower] of [
      [living1, 3],
      [living2, 1],
      [dead, 6],
    ] as const) {
      createMerchantCompanyShareMut(state, { companyId: company.id, holderPersonId, rawPower })
    }
    return { state, companyId: company.id }
  }

  it('存命の出資者へ出資比で分配する (故人の持分は除く)', () => {
    const { state, companyId } = fixture(400, { holdersAlive: true })
    const personsBefore = state.persons
    dissolveMerchantCompaniesOfHouseMut(state, houseId, 5)
    expect(state.persons[living1]!.wealth).toBeCloseTo(310, 9)
    expect(state.persons[living2]!.wealth).toBeCloseTo(100, 9)
    expect(state.persons[dead]!.wealth).toBe(0)
    expect(state.polities[polityId]!.treasury).toBe(50)
    expect(state.merchantCompanies[companyId]).toMatchObject({
      treasury: 0,
      status: 'dissolved',
      closedWeek: 5,
    })
    // 呼び出し側は persons を複製せずに渡すので、元の slice を書き換えてはいけない。
    expect(personsBefore[living1]!.wealth).toBe(10)
  })

  it('存命の出資者がいなければ本店所在地の terminal Polity が収公する', () => {
    const { state, companyId } = fixture(400, { holdersAlive: false })
    dissolveMerchantCompaniesOfHouseMut(state, houseId, 5)
    expect(state.polities[polityId]!.treasury).toBeCloseTo(450, 9)
    expect(state.merchantCompanies[companyId]!.treasury).toBe(0)
  })

  it('負の treasury は誰にも引き継がない', () => {
    const { state } = fixture(-40, { holdersAlive: true })
    dissolveMerchantCompaniesOfHouseMut(state, houseId, 5)
    expect(state.persons[living1]!.wealth).toBe(10)
    expect(state.polities[polityId]!.treasury).toBe(50)
  })
})
