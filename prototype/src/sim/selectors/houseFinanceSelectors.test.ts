import { describe, expect, it } from 'vitest'
import {
  createPolityId,
  createHouseId,
  createPersonId,
  createProvinceId,
  createRealEstateAssetId,
} from '../types/ids'
import type { HoldingId, RealEstateSeizureId } from '../types/ids'
import type { RealEstateAsset } from '../types/realEstateAsset'
import { assetOwnerKey } from '../types/realEstateAsset'
import {
  makeEmptyV016State,
  withHouse,
  withPolity,
  withPerson,
  withProvince,
  bindProvinceToHouseViaPolity,
} from '../testFixtures'
import { createOfficeAssignment } from '../mutations/officeMutations'
import {
  getHouseProjectedAnnualIncome,
  getHouseAnnualOfficeSalary,
  getHouseProjectedAnnualBalance,
  hasGainfulOffice,
} from './houseFinanceSelectors'

// PolitySurplus 定数 (landContractConfig): reserveBase=50, perHolding=50, rate=0.15
// holdingCount=0 (province 未束縛) なので reserveTarget=50。
// 分配は年 12 回 → annual = sharePct × max(0, treasury-50)×0.15 × 12

describe('getHouseAnnualOfficeSalary', () => {
  it('役職を持たない家は 0', () => {
    const houseId = createHouseId('h', 0)
    let state = makeEmptyV016State()
    state = withHouse(state, houseId)
    expect(getHouseAnnualOfficeSalary(state, houseId)).toBe(0)
  })

  it('有給役職フルセットは 10+10+10+5=35', () => {
    const houseId = createHouseId('h', 0)
    const p1 = createPersonId('pe', 1)
    const p2 = createPersonId('pe', 2)
    const p3 = createPersonId('pe', 3)
    const p4 = createPersonId('pe', 4)
    let state = makeEmptyV016State()
    state = withHouse(state, houseId)
    state = withPerson(state, p1, { houseId })
    state = withPerson(state, p2, { houseId })
    state = withPerson(state, p3, { houseId })
    state = withPerson(state, p4, { houseId })
    const ref = { kind: 'house', id: houseId } as const
    state = createOfficeAssignment(state, ref, 'administrator', p1)
    state = createOfficeAssignment(state, ref, 'treasurer', p2)
    state = createOfficeAssignment(state, ref, 'military', p3)
    state = createOfficeAssignment(state, ref, 'advisor', p4)
    expect(getHouseAnnualOfficeSalary(state, houseId)).toBe(35)
  })
})

// v0.42 §19.2: share 比例 → influence 比例の投影。
// 土地で polity に関与する家だけが収入投影を持つ (getHousePolityIds 走査)。
describe('getHouseProjectedAnnualIncome', () => {
  it('polity に関与しない家は 0', () => {
    const houseId = createHouseId('h', 0)
    let state = makeEmptyV016State()
    state = withHouse(state, houseId)
    expect(getHouseProjectedAnnualIncome(state, houseId)).toBe(0)
  })

  it('単独 influence holder: annual = (treasury - reserve)×0.15×12 の全額', () => {
    const houseId = createHouseId('h', 0)
    const polityId = createPolityId('c', 0)
    const provinceId = createProvinceId('p', 0)
    let state = makeEmptyV016State()
    state = withProvince(state, provinceId)
    state = withHouse(state, houseId, { seatProvinceId: provinceId })
    state = withPolity(state, polityId, { treasury: 300, ownerHouseId: houseId })
    state = bindProvinceToHouseViaPolity(state, provinceId, polityId, houseId)
    // 唯一の House entry → influence 100%。
    // holdingCount=1 → reserveTarget = 50 + 50 = 100; distributable = (300-100)*0.15 = 30
    // annual = 30 × 12 = 360
    expect(getHouseProjectedAnnualIncome(state, houseId)).toBeCloseTo(360, 6)
  })

  it('treasury が reserveTarget 以下なら収入 0', () => {
    const houseId = createHouseId('h', 0)
    const polityId = createPolityId('c', 0)
    const provinceId = createProvinceId('p', 0)
    let state = makeEmptyV016State()
    state = withProvince(state, provinceId)
    state = withHouse(state, houseId, { seatProvinceId: provinceId })
    state = withPolity(state, polityId, { treasury: 40, ownerHouseId: houseId })
    state = bindProvinceToHouseViaPolity(state, provinceId, polityId, houseId)
    expect(getHouseProjectedAnnualIncome(state, houseId)).toBe(0)
  })

  it('influence 比例: 他の influence holder がいると割合で按分される', () => {
    // 注: 投影の走査対象は土地で関与する polity (getHousePolityIds)。office のみの家 (B) の
    // 取り分は投影に乗らない (過小評価側に倒す設計) が、A の取り分は B の influence 分だけ
    // 100% から目減りする — その按分を検証する。
    const houseAId = createHouseId('h', 0)
    const houseBId = createHouseId('h', 1)
    const officerBId = createPersonId('pe', 8)
    const polityId = createPolityId('c', 0)
    const provinceAId = createProvinceId('p', 0)
    let state = makeEmptyV016State()
    state = withProvince(state, provinceAId)
    state = withHouse(state, houseAId, { seatProvinceId: provinceAId })
    state = withHouse(state, houseBId, { seatProvinceId: provinceAId })
    state = withPerson(state, officerBId, { houseId: houseBId })
    state = withPolity(state, polityId, { treasury: 300, ownerHouseId: houseAId })
    state = bindProvinceToHouseViaPolity(state, provinceAId, polityId, houseAId)
    const soleIncome = getHouseProjectedAnnualIncome(state, houseAId)
    // B の member を polity office に就けると B の influence entry が立ち、A の percent が下がる
    state = createOfficeAssignment(
      state,
      { kind: 'polity', id: polityId },
      'administrator',
      officerBId,
    )
    const sharedIncomeA = getHouseProjectedAnnualIncome(state, houseAId)
    expect(soleIncome).toBeCloseTo(360, 6)
    expect(sharedIncomeA).toBeLessThan(soleIncome)
    expect(sharedIncomeA).toBeGreaterThan(0)
  })
})

describe('getHouseProjectedAnnualBalance', () => {
  it('収入 − 役職給与', () => {
    const houseId = createHouseId('h', 0)
    const polityId = createPolityId('c', 0)
    const provinceId = createProvinceId('p', 0)
    const p1 = createPersonId('pe', 1)
    let state = makeEmptyV016State()
    state = withProvince(state, provinceId)
    state = withHouse(state, houseId, { seatProvinceId: provinceId })
    state = withPerson(state, p1, { houseId })
    state = withPolity(state, polityId, { treasury: 300, ownerHouseId: houseId })
    state = bindProvinceToHouseViaPolity(state, provinceId, polityId, houseId)
    state = createOfficeAssignment(state, { kind: 'house', id: houseId }, 'administrator', p1)
    // income 360 - salary 10 = 350
    expect(getHouseProjectedAnnualBalance(state, houseId)).toBeCloseTo(350, 6)
  })
})

// v0.48: 給与 0 の leader 肩書きは家の収入が無ければ無役扱い。
describe('hasGainfulOffice', () => {
  it('active office を持たない人物は無役 (false)', () => {
    const houseId = createHouseId('h', 0)
    const personId = createPersonId('pe', 1)
    let state = makeEmptyV016State()
    state = withHouse(state, houseId)
    state = withPerson(state, personId, { houseId })
    expect(hasGainfulOffice(state, personId)).toBe(false)
  })

  it('無領地の家の家長 (house:leader のみ・収入 0) は無役扱い (false)', () => {
    const houseId = createHouseId('h', 0)
    const headId = createPersonId('pe', 1)
    let state = makeEmptyV016State()
    state = withHouse(state, houseId)
    state = withPerson(state, headId, { houseId })
    state = createOfficeAssignment(state, { kind: 'house', id: houseId }, 'leader', headId)
    expect(getHouseProjectedAnnualIncome(state, houseId)).toBe(0)
    expect(hasGainfulOffice(state, headId)).toBe(false)
  })

  it('国庫が枯れた名目 Polity の polity:leader (収入 0) は無役扱い (false)', () => {
    const houseId = createHouseId('h', 0)
    const leaderId = createPersonId('pe', 1)
    const polityId = createPolityId('c', 0)
    let state = makeEmptyV016State()
    state = withHouse(state, houseId)
    state = withPerson(state, leaderId, { houseId })
    // treasury が reserveTarget(50) 以下 → 分配可能額 0 → 家の収入 0。
    // (国庫があり分配できる名目 Polity なら income > 0 で実職扱いになるのが正しい)
    state = withPolity(state, polityId, { treasury: 40, ownerHouseId: houseId })
    state = createOfficeAssignment(state, { kind: 'polity', id: polityId }, 'leader', leaderId)
    expect(getHouseProjectedAnnualIncome(state, houseId)).toBe(0)
    expect(hasGainfulOffice(state, leaderId)).toBe(false)
  })

  it('実 Polity を持つ家の家長 (収入 > 0) は実職 (true)', () => {
    const houseId = createHouseId('h', 0)
    const headId = createPersonId('pe', 1)
    const polityId = createPolityId('c', 0)
    const provinceId = createProvinceId('p', 0)
    let state = makeEmptyV016State()
    state = withProvince(state, provinceId)
    state = withHouse(state, houseId, { seatProvinceId: provinceId })
    state = withPerson(state, headId, { houseId })
    state = withPolity(state, polityId, { treasury: 300, ownerHouseId: houseId })
    state = bindProvinceToHouseViaPolity(state, provinceId, polityId, houseId)
    state = createOfficeAssignment(state, { kind: 'house', id: houseId }, 'leader', headId)
    expect(getHouseProjectedAnnualIncome(state, houseId)).toBeGreaterThan(0)
    expect(hasGainfulOffice(state, headId)).toBe(true)
  })

  it('非 leader 役職 (administrator) 保持者は収入に関わらず実職 (true)', () => {
    const houseId = createHouseId('h', 0)
    const officerId = createPersonId('pe', 1)
    let state = makeEmptyV016State()
    state = withHouse(state, houseId)
    state = withPerson(state, officerId, { houseId })
    // 収入 0 の家でも、給与つきの非 leader 役職は実職
    state = createOfficeAssignment(
      state,
      { kind: 'house', id: houseId },
      'administrator',
      officerId,
    )
    expect(getHouseProjectedAnnualIncome(state, houseId)).toBe(0)
    expect(hasGainfulOffice(state, officerId)).toBe(true)
  })
})

describe('v0.69 押領中の不動産は収入投影に入れない', () => {
  const houseId = createHouseId('h', 0)
  const leaderId = createPersonId('pe', 1)
  const assetId = createRealEstateAssetId(0)
  function fixture(seized: boolean) {
    let state = makeEmptyV016State()
    state = withProvince(state, createProvinceId('p', 0))
    const holdingId = Object.keys(state.holdings)[0] as HoldingId
    state = withHouse(state, houseId)
    state = withPerson(state, leaderId, { houseId })
    state = createOfficeAssignment(state, { kind: 'house', id: houseId }, 'leader', leaderId)
    const owner = { kind: 'house' as const, id: houseId }
    const asset: RealEstateAsset = {
      id: assetId,
      holdingId,
      realEstateKind: 'farm',
      level: 1,
      createdWeek: 0,
      recipeSlots: {},
      owner,
    }
    return {
      ...state,
      realEstateAssets: { [assetId]: asset },
      realEstateAssetIndex: {
        byHolding: { [holdingId]: [assetId] },
        byOwner: { [assetOwnerKey(owner)]: [assetId] },
      },
      realEstateSeizureIndex: {
        ...state.realEstateSeizureIndex,
        byAsset: seized ? { [assetId as string]: 'rs-0' as RealEstateSeizureId } : {},
      },
      monthlyHoldingResourceRevenue: {
        [holdingId]: {
          holdingId,
          week: 0,
          totalNetRevenue: 100,
          byResource: {},
          assetResults: [
            {
              assetId,
              holdingId,
              outputs: {},
              inputs: {},
              recipeBreakdown: [],
              grossRevenue: 100,
              inputCost: 0,
              netRevenue: 100,
              wageShare: 0,
              ownerDividendShare: 0,
              inputFulfillment: 1,
            },
          ],
        },
      },
    }
  }

  it('押領されていなければ収入に数え、家長は実職扱い', () => {
    const state = fixture(false)
    expect(getHouseProjectedAnnualIncome(state, houseId)).toBeGreaterThan(0)
    expect(hasGainfulOffice(state, leaderId)).toBe(true)
  })

  it('全収入を押領された家は投影収入 0 で、家長は無役扱い (代官候補に戻る)', () => {
    const state = fixture(true)
    expect(getHouseProjectedAnnualIncome(state, houseId)).toBe(0)
    expect(hasGainfulOffice(state, leaderId)).toBe(false)
  })
})
