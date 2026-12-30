import { describe, expect, it } from 'vitest'
import { runMerchantCompanyDecisionSystem } from './merchantCompanyDecisionSystem'
import { createTickContext } from './context'
import { createRng } from '../rng/rng'
import { defaultConfig } from '../config/defaultConfig'
import {
  createMerchantCompanyMut,
  createMerchantCompanyEstablishmentMut,
  createMerchantCompanyShareMut,
} from '../mutations/merchantMutations'
import { makeEmptyV016State, withHouse, withPerson, withProvince } from '../testFixtures'
import {
  createHouseId,
  createMerchantCompanyId,
  createPersonId,
  createProvinceId,
} from '../types/ids'
import type { HoldingId } from '../types/ids'

// 隣接 state も交易路も無く、資金だけ潤沢な商会 (他に投資先が無い = HQ 増築 fallback に落ちる)。
function decideWithHqLevel(level: number): string[] {
  const houseId = createHouseId('dh', 0)
  const ownerId = createPersonId('pe', 1)
  let state = makeEmptyV016State()
  state = withProvince(state, createProvinceId('p', 0))
  state = withHouse(state, houseId)
  state = withPerson(state, ownerId, { houseId })
  const hq = createMerchantCompanyEstablishmentMut(state, {
    companyId: createMerchantCompanyId(state.nextMerchantCompanyId),
    holdingId: Object.keys(state.holdings)[0] as HoldingId,
    kind: 'headquarters',
    level,
    createdWeek: 0,
  })
  const company = createMerchantCompanyMut(state, {
    nameKey: 'mc',
    ownerHouseId: houseId,
    treasury: 10000,
    createdWeek: 0,
    headquartersEstablishmentId: hq.id,
  })
  createMerchantCompanyShareMut(state, {
    companyId: company.id,
    holderPersonId: ownerId,
    rawPower: 1,
  })
  const out = runMerchantCompanyDecisionSystem(
    createTickContext({ state, config: defaultConfig, rng: createRng('t') }),
  )
  return Object.values(out.state.projects).map((p) => p.kind)
}

describe('v0.69 商会本店のレベル上限', () => {
  it('上限未満なら余剰資金で本店を増築する', () => {
    expect(decideWithHqLevel(defaultConfig.merchantHeadquartersMaxLevel - 1)).toEqual([
      'upgrade_company_headquarters',
    ])
  })

  it('上限に達したら増築しない', () => {
    expect(decideWithHqLevel(defaultConfig.merchantHeadquartersMaxLevel)).toEqual([])
  })
})
