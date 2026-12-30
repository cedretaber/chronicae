import { describe, it, expect } from 'vitest'
import {
  bindProvinceToHouseViaPolity,
  makeEmptyV016State,
  withHouse,
  withPolity,
  withProvince,
} from '../testFixtures'
import { createRng } from '../rng/rng'
import { defaultConfig } from '../config/defaultConfig'
import { createTickContext } from './context'
import { createChildLandContract } from '../mutations/landContractMutations'
import { runTaxRevisionSystem } from './taxRevisionSystem'
import type { HouseId, PolityId, ProvinceId } from '../types/ids'

const P = 'pr-1' as ProvinceId
const LORD = 'c-lord' as PolityId
const VASSAL = 'c-vassal' as PolityId
const H_LORD = 'h-lord' as HouseId
const H_VASSAL = 'h-vassal' as HouseId

function makeWorld(lordTreasury: number, vassalTreasury: number) {
  let s = makeEmptyV016State()
  s = withProvince(s, P)
  s = withHouse(s, H_LORD, { seatProvinceId: P })
  s = withHouse(s, H_VASSAL, { seatProvinceId: P })
  s = withPolity(s, LORD, { rank: 2, capitalProvinceId: P, treasury: lordTreasury })
  s = withPolity(s, VASSAL, {
    rank: 3,
    capitalProvinceId: P,
    ownerHouseId: H_VASSAL,
    treasury: vassalTreasury,
  })
  s = bindProvinceToHouseViaPolity(s, P, LORD, H_LORD)
  s = {
    ...s,
    polities: { ...s.polities, [LORD]: { ...s.polities[LORD]!, treasury: lordTreasury } },
  }
  const holdingId = s.provinces[P]!.holdingIds[0]!
  const rootId = s.landContractIndex.byHolding[holdingId]![0]!
  const child = createChildLandContract(s, {
    provinceId: P,
    parentContractId: rootId,
    granteePolityId: VASSAL,
    taxRateToGrantor: 0.2,
    holdingId,
  })
  return { state: child.state, rootId, childId: child.contractId }
}

// 国庫不足だけで判断が決まるよう、他の加点を消す。
const config = {
  ...defaultConfig,
  taxRevisionTreasuryNeedFactor: 1,
  taxRevisionTreasuryThreshold: 100,
  taxRevisionLowUnrestFactor: 0,
}
const run = (state: ReturnType<typeof makeWorld>['state']) =>
  runTaxRevisionSystem(createTickContext({ state, rng: createRng('tax'), config })).state

describe('税率改定 (v0.70)', () => {
  it('上位の国が困窮すると、下位から受け取る率を上げる', () => {
    const { state, rootId, childId } = makeWorld(0, 1000)
    const next = run(state)
    expect(next.landContracts[childId]!.terms.taxRateToGrantor).toBeGreaterThan(0.2)
    expect(next.landContracts[rootId]!.terms.taxRateToGrantor).toBe(0)
  })

  it('困窮した下位の国が、自分の上納率を上げることはない', () => {
    const { state, childId } = makeWorld(1000, 0)
    expect(run(state).landContracts[childId]!.terms.taxRateToGrantor).toBe(0.2)
  })
})
