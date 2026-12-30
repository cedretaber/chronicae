import { describe, it, expect } from 'vitest'
import {
  makeEmptyV016State,
  withHolding,
  withHouse,
  withPolity,
  withPolityLeader,
  withPerson,
  withProvince,
  bindProvinceToHouseViaPolity,
} from '../testFixtures'
import {
  applyLandContractTransferPlan,
  createChildLandContract,
} from '../mutations/landContractMutations'
import { createLandContractDefaultMut } from '../mutations/landContractDefaultMutations'
import { getHoldingTerminalPolityId } from '../selectors/landContractSelectors'
import { runObligationConsistencySystem } from './obligationConsistencySystem'
import { cancelOrphanedLandContractDefaults } from './cancelOrphanedLandContractDefaults'
import { runPrescriptionSystem } from './prescriptionSystem'
import { runControlSystem } from './controlSystem'
import { runTaxRevisionSystem } from './taxRevisionSystem'
import { createTickContext, type TickContext } from './context'
import { createRng } from '../rng/rng'
import { defaultConfig } from '../config/defaultConfig'
import type {
  HoldingId,
  HouseId,
  LandContractDefaultId,
  LandContractId,
  PersonId,
  PolityId,
  ProjectId,
  ProvinceId,
} from '../types/ids'
import type { Project } from '../types/project'
import type { WorldState } from '../types/world'

const PR = 'pr-1' as ProvinceId
const LORD = 'c-lord' as PolityId
const VASSAL = 'c-vassal' as PolityId
const BUYER = 'c-buyer' as PolityId
const HOUSE = 'h-1' as HouseId
const PROJECT = 'proj-enforce' as ProjectId

function ctxOf(state: WorldState, config = defaultConfig): TickContext {
  return createTickContext({ state, rng: createRng('default-lifecycle'), config })
}

// LORD → VASSAL の契約に上納不履行があり、LORD の取り立て Project が走っている世界。
function makeWorld(startedWeek = 0): {
  state: WorldState
  holdingId: HoldingId
  contractId: LandContractId
  defaultId: LandContractDefaultId
} {
  let s = makeEmptyV016State()
  s = { ...s, absoluteWeek: 48 * 40 }
  s = withProvince(s, PR)
  s = withHouse(s, HOUSE, { seatProvinceId: PR })
  s = withPolity(s, LORD, { rank: 2, capitalProvinceId: PR })
  s = withPolity(s, VASSAL, { rank: 3, capitalProvinceId: PR })
  s = withPolity(s, BUYER, { rank: 3, capitalProvinceId: PR })
  s = bindProvinceToHouseViaPolity(s, PR, LORD, HOUSE)
  const holdingId = s.provinces[PR]!.holdingIds[0]!
  const child = createChildLandContract(s, {
    provinceId: PR,
    parentContractId: s.landContractIndex.byHolding[holdingId]![0]!,
    granteePolityId: VASSAL,
    taxRateToGrantor: 0.3,
    holdingId,
  })
  s = child.state
  const d = createLandContractDefaultMut(s, {
    origin: 'tax_default',
    holdingId,
    occupiedByPolityId: VASSAL,
    claimantPolityId: LORD,
    targetLandContractId: child.contractId,
    originalGranteePolityId: VASSAL,
    originalTaxRateToGrantor: 0.3,
    startedWeek,
  })
  s.landContractDefaults[d.id] = { ...d, activeEnforceProjectId: PROJECT }
  s.projects[PROJECT] = {
    id: PROJECT,
    owner: { kind: 'polity', id: LORD },
    origin: { kind: 'system', reasonKey: 'test' },
    kind: 'enforce_land_contract_default',
    creatorPersonId: 'pe-1' as PersonId,
    supervisorPersonId: 'pe-1' as PersonId,
    status: 'active',
    currentStageKey: 'prepare_argument',
    budget: 0,
    spentBudget: 0,
    progress: 0,
    targetProgress: 100,
    createdWeek: 0,
    reasonIds: [],
    targetLandContractDefaultId: d.id,
    landContractId: child.contractId,
    holdingId,
    counterpartyPolityId: VASSAL,
  } as unknown as Project
  return { state: s, holdingId, contractId: child.contractId, defaultId: d.id }
}

// 契約 ID を保ったまま受け手だけが替わる (買収・征服と同じ経路)。
function handOver(state: WorldState, holdingId: HoldingId, contractId: LandContractId): WorldState {
  return applyLandContractTransferPlan(
    state,
    { kind: 'swap_grantee', contractId },
    { holdingId, toPolityId: BUYER, provinceId: PR },
  )
}

describe('上納不履行の当事者が替わったとき (v0.69)', () => {
  for (const [name, run] of [
    ['obligationConsistency', runObligationConsistencySystem],
    ['weekly sweep', cancelOrphanedLandContractDefaults],
  ] as const) {
    it(`${name}: 不履行と取り立て Project を取り消す`, () => {
      const { state, holdingId, contractId, defaultId } = makeWorld()
      const next = run(ctxOf(handOver(state, holdingId, contractId)))
      expect(next.state.landContractDefaults[defaultId]?.status).toBe('cancelled')
      expect(next.state.projects[PROJECT]?.status).toBe('cancelled')
      expect(next.events.map((e) => e.type)).toEqual(['LAND_CONTRACT_DEFAULT_CANCELLED'])
    })

    it(`${name}: 当事者が同じなら何もしない`, () => {
      const { state, defaultId } = makeWorld()
      const next = run(ctxOf(state))
      expect(next.state.landContractDefaults[defaultId]?.status).toBe('active')
      expect(next.state.projects[PROJECT]?.status).toBe('active')
    })
  }

  it('時効: 当事者が替わっていたら契約を取り除かない', () => {
    const { state, holdingId, contractId, defaultId } = makeWorld()
    const moved = handOver(state, holdingId, contractId)
    const next = runPrescriptionSystem(ctxOf(moved))
    expect(next.state.landContractDefaults[defaultId]?.status).toBe('active')
    expect(next.state.landContractIndex.byHolding[holdingId]).toHaveLength(2)
  })

  it('時効: 反乱中の共和国の占拠が合法化されたら独立が確立する', () => {
    const { state, holdingId, defaultId } = makeWorld()
    state.landContractDefaults[defaultId] = {
      ...state.landContractDefaults[defaultId]!,
      origin: 'revolt_independence',
    }
    state.polities[VASSAL] = {
      ...state.polities[VASSAL]!,
      kind: 'commonwealth',
      origin: {
        kind: 'popular_revolt',
        originalPolityId: LORD,
        provinceId: PR,
        holdingIds: [holdingId],
        popClass: 'lower',
        leaderPersonId: 'pe-1' as PersonId,
        startedWeek: 0,
      },
      revoltState: { kind: 'revolting', revoltDefaultIds: [defaultId] },
    }
    const next = runPrescriptionSystem(ctxOf(state))
    expect(next.state.landContractDefaults[defaultId]?.status).toBe('legalized')
    expect(next.state.polities[VASSAL]?.revoltState?.kind).toBe('established')
  })
})

describe('taxRevisionSystem の契約保護 (v0.69)', () => {
  function run(protectedUntil: number | undefined): number {
    const { state, contractId, defaultId } = makeWorld()
    // 不履行中の契約は対象外なので外しておく。
    delete state.landContractDefaults[defaultId]
    state.landContractDefaultIndex.byContract = {}
    state.landContracts[contractId] = {
      ...state.landContracts[contractId]!,
      ...(protectedUntil !== undefined ? { termsProtectedUntilWeek: protectedUntil } : {}),
    }
    const config = { ...defaultConfig, taxRevisionTreasuryNeedFactor: 1000 }
    return runTaxRevisionSystem(ctxOf(state, config)).state.landContracts[contractId]!.terms
      .taxRateToGrantor
  }

  it('保護期間中は増税せず、期間が過ぎれば増税する', () => {
    expect(run(48 * 40 + 1)).toBe(0.3)
    expect(run(48 * 40)).toBeGreaterThan(0.3)
  })
})

describe('controlSystem: 複数の国が分け持つ province (v0.69)', () => {
  it('それぞれの holding を自国の首都からの距離で計算する', () => {
    let s = makeEmptyV016State()
    const far = 'pr-far' as ProvinceId
    const mid = 'pr-mid' as ProvinceId
    s = withProvince(s, PR, { neighbors: [mid] })
    s = withProvince(s, mid, { neighbors: [PR, far] })
    s = withProvince(s, far, { neighbors: [mid] })
    const mine = 'hl-mine' as HoldingId
    s = withHolding(s, mine, PR)
    s = withHolding(s, 'hl-third' as HoldingId, PR)
    s = withHouse(s, HOUSE, { seatProvinceId: PR })
    // PR の多数派 LORD の首都は遠く、少数派 VASSAL の首都は PR にある。
    s = withPolity(s, LORD, { rank: 2, capitalProvinceId: far })
    s = withPolity(s, VASSAL, { rank: 3, capitalProvinceId: PR })
    s = bindProvinceToHouseViaPolity(s, PR, LORD, HOUSE)
    s = createChildLandContract(s, {
      provinceId: PR,
      parentContractId: s.landContractIndex.byHolding[mine]![0]!,
      granteePolityId: VASSAL,
      taxRateToGrantor: 0.3,
      holdingId: mine,
    }).state
    s = withHouse(s, 'h-cw' as HouseId)
    s = withPerson(s, 'pe-1' as PersonId, { houseId: 'h-cw' as HouseId })
    s = withPolityLeader(s, VASSAL, 'pe-1' as PersonId)
    expect(getHoldingTerminalPolityId(s, mine)).toBe(VASSAL)

    const next = runControlSystem(ctxOf(s)).state
    expect(next.holdings[mine]?.polityControl).toBe(100)
    expect(next.holdings['hl-third' as HoldingId]?.polityControl).toBeLessThan(100)
  })
})
