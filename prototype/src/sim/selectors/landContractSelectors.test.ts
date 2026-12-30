import { describe, it, expect } from 'vitest'
import {
  makeEmptyV016State,
  withHolding,
  withHouse,
  withPolity,
  withProvince,
  bindProvinceToHouseViaPolity,
} from '../testFixtures'
import { createChildLandContract } from '../mutations/landContractMutations'
import {
  arePartiesOfLandContract,
  getPolityGrantedProvinceIds,
  getPolityHoldingCount,
  getPolityOverlordProvinceIds,
  getPolityTerminalProvinceIds,
  getProvinceDevelopmentFromHoldings,
} from './landContractSelectors'
import { getHousePrimaryPolityId } from './polityRelations'
import type { HoldingId, HouseId, PolityId, ProvinceId } from '../types/ids'
import type { WorldState } from '../types/world'

const PR = 'pr-1' as ProvinceId
const LORD = 'c-lord' as PolityId
const VASSAL = 'c-vassal' as PolityId
const HOUSE = 'h-1' as HouseId
const EXTRA = ['hl-x1', 'hl-x2'] as HoldingId[]

// 1 province に 3 holding。LORD が全部を持ち、うち 1 つを VASSAL に授ける。
function makeWorld(): { state: WorldState; granted: HoldingId } {
  let s = makeEmptyV016State()
  s = withProvince(s, PR)
  for (const id of EXTRA) s = withHolding(s, id, PR)
  s = withHouse(s, HOUSE, { seatProvinceId: PR })
  s = withPolity(s, LORD, { rank: 2, capitalProvinceId: PR })
  s = withPolity(s, VASSAL, { rank: 3, capitalProvinceId: PR })
  s = bindProvinceToHouseViaPolity(s, PR, LORD, HOUSE)
  const granted = EXTRA[0]!
  s = createChildLandContract(s, {
    provinceId: PR,
    parentContractId: s.landContractIndex.byHolding[granted]![0]!,
    granteePolityId: VASSAL,
    taxRateToGrantor: 0.3,
    holdingId: granted,
  }).state
  return { state: s, granted }
}

describe('landContractSelectors: 1 province に複数の契約を持つ国 (v0.69)', () => {
  it('holding 数は子契約のない契約の数になる', () => {
    const { state } = makeWorld()
    expect(getPolityHoldingCount(state, LORD)).toBe(2)
    expect(getPolityHoldingCount(state, VASSAL)).toBe(1)
  })

  it('province の列は重複を含まない', () => {
    const { state } = makeWorld()
    expect(getPolityGrantedProvinceIds(state, LORD)).toEqual([PR])
    expect(getPolityTerminalProvinceIds(state, LORD)).toEqual([PR])
    expect(getPolityOverlordProvinceIds(state, LORD)).toEqual([PR])
    expect(getPolityOverlordProvinceIds(state, VASSAL)).toEqual([])
  })

  it('development は config を省略しても 0 にならない', () => {
    const { state } = makeWorld()
    expect(getProvinceDevelopmentFromHoldings(state, PR)).toBeGreaterThan(0)
  })

  it('契約の当事者は受け手と直接の与え手だけ (順不同)', () => {
    const { state, granted } = makeWorld()
    const child = state.landContractIndex.byHolding[granted]![1]!
    expect(arePartiesOfLandContract(state, child, LORD, VASSAL)).toBe(true)
    expect(arePartiesOfLandContract(state, child, VASSAL, LORD)).toBe(true)
    expect(arePartiesOfLandContract(state, child, VASSAL, 'c-other' as PolityId)).toBe(false)
  })
})

describe('getHousePrimaryPolityId (v0.69)', () => {
  it('province 数が同じなら発展度の高い国を選ぶ', () => {
    let s = makeEmptyV016State()
    const poor = 'pr-poor' as ProvinceId
    const rich = 'pr-rich' as ProvinceId
    s = withProvince(s, poor)
    s = withProvince(s, rich)
    // rich の holding の施設だけ発展させる。
    const richHolding = s.provinces[rich]!.holdingIds[0]!
    for (const impId of s.holdingImprovementIndex.byHolding[richHolding] ?? []) {
      s.holdingImprovements[impId] = { ...s.holdingImprovements[impId]!, level: 5 }
    }
    // 本拠地のある国は無条件に優先されるので、どちらの国でもない土地に置く。
    s = withProvince(s, PR)
    s = withHouse(s, HOUSE, { seatProvinceId: PR })
    // ID 昇順では c-a が先。発展度が比べられていなければ c-a になる。
    s = withPolity(s, 'c-a' as PolityId, { capitalProvinceId: poor })
    s = withPolity(s, 'c-b' as PolityId, { capitalProvinceId: rich })
    s = bindProvinceToHouseViaPolity(s, poor, 'c-a' as PolityId, HOUSE)
    s = bindProvinceToHouseViaPolity(s, rich, 'c-b' as PolityId, HOUSE)
    expect(getHousePrimaryPolityId(s, HOUSE)).toBe('c-b')
  })
})
