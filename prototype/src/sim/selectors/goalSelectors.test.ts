import { describe, expect, it } from 'vitest'
import {
  createProvinceId,
  createHoldingId,
  createPolityId,
  createHouseId,
  createPersonId,
  createGoalId,
  createClaimId,
  createLandContractId,
} from '../types/ids'
import type { PersonId, ProvinceId, HouseId } from '../types/ids'
import type { EntityRef, DecisionSubjectRef } from '../types/goal'
import {
  makeEmptyV016State,
  withPolity,
  withHouse,
  withPerson,
  withProvince,
  bindProvinceToHouseViaPolity,
  bindProvinceToPolity,
  withPolityLeader,
  withGoal,
} from '../testFixtures'
import { defaultConfig } from '../config/defaultConfig'
import {
  aimSlotKey,
  computeAimCapacityForGoal,
  isPolityRoleEligibleCandidate,
  selectMovementBeneficiary,
  scoreHouseGoalKind,
  pickAimForGoal,
  findSubjugationTarget,
} from './goalSelectors'
import { createHouseShare } from '../mutations/shareMutations'
import { createRng } from '../rng/rng'
import { houseAttitudeKey } from '../helpers/attitudeHelpers'

// v0.43 Aim 並列化: aimSlotKey は「生成側の候補除外」と「integrity の重複検査」が共有する
// 唯一のキー。両者が同じ (kind, target) に対して同じ文字列を返すこと、および異なる対象が
// 衝突しないことが、並列 Aim の正しさ (同一対象の二重 Aim 禁止) を担保する。
describe('aimSlotKey', () => {
  it('target ありは kind と target の両方でキーが分かれる', () => {
    const provA: EntityRef = { kind: 'province', id: createProvinceId('p', 1) }
    const provB: EntityRef = { kind: 'province', id: createProvinceId('p', 2) }
    // 同 kind・別 target → 別スロット (別々の province を並列に対象にできる)
    expect(aimSlotKey('develop_owned_holding', provA)).not.toBe(
      aimSlotKey('develop_owned_holding', provB),
    )
  })

  it('同 kind・同 target は同一キー (= 二重 Aim を弾く根拠)', () => {
    const holding: EntityRef = { kind: 'holding', id: createHoldingId(7) }
    expect(aimSlotKey('develop_owned_holding', holding)).toBe(
      aimSlotKey('develop_owned_holding', holding),
    )
  })

  it('同 target でも kind が違えば別スロット', () => {
    const polity: EntityRef = { kind: 'polity', id: createPolityId('c', 3) }
    expect(aimSlotKey('steer_polity_internal_development', polity)).not.toBe(
      aimSlotKey('steer_polity_diplomatic_expansion', polity),
    )
  })

  it('target なし (例: patronize_artist) は kind のみがキー', () => {
    expect(aimSlotKey('patronize_artist')).toBe('patronize_artist')
    // target なし同士は同 kind なら衝突 → house は同種 prestige Aim を 2 つ並列に持てない
    expect(aimSlotKey('patronize_artist')).toBe(aimSlotKey('patronize_artist'))
    expect(aimSlotKey('patronize_artist')).not.toBe(aimSlotKey('commission_chronicle'))
  })

  it('target あり vs なしは衝突しない', () => {
    const polity: EntityRef = { kind: 'polity', id: createPolityId('c', 5) }
    expect(aimSlotKey('steer_polity_diplomatic_expansion', polity)).not.toBe(
      aimSlotKey('steer_polity_diplomatic_expansion'),
    )
  })
})

// v0.43 Aim 並列化: 並列上限は owner の規模/予算に連動する (小国は base、大国ほど ceiling まで)。
// defaultConfig: base=1, ceiling=4, treasuryPerSlot=300, membersPerSlot=6, wealthPerSlot=150。
describe('computeAimCapacityForGoal', () => {
  function members(n: number): PersonId[] {
    return Array.from({ length: n }, (_, i) => createPersonId('p', i))
  }

  it('小国 (province 0・treasury 0) は base のみ = 1', () => {
    const id = createPolityId('c', 1)
    const state = withPolity(makeEmptyV016State(), id, { treasury: 0 })
    const owner: DecisionSubjectRef = { kind: 'polity', id }
    expect(computeAimCapacityForGoal(state, defaultConfig, owner)).toBe(1)
  })

  it('予算が増えるほど枠が増え ceiling でクランプ (treasury 600 → 3, 1500 → 4)', () => {
    const id = createPolityId('c', 2)
    const owner: DecisionSubjectRef = { kind: 'polity', id }
    const rich = withPolity(makeEmptyV016State(), id, { treasury: 600 })
    expect(computeAimCapacityForGoal(rich, defaultConfig, owner)).toBe(3) // 1 + floor(600/300)
    const richer = withPolity(makeEmptyV016State(), id, { treasury: 1500 })
    expect(computeAimCapacityForGoal(richer, defaultConfig, owner)).toBe(4) // clamp(1+5, 1, 4)
  })

  it('家は member 数と wealth で枠が増える', () => {
    const id = createHouseId('h', 1)
    const owner: DecisionSubjectRef = { kind: 'house', id }
    const small = withHouse(makeEmptyV016State(), id, { memberIds: members(3), wealth: 0 })
    expect(computeAimCapacityForGoal(small, defaultConfig, owner)).toBe(1)
    const big = withHouse(makeEmptyV016State(), id, { memberIds: members(12), wealth: 300 })
    // 1 + floor(12/6) + floor(300/150) = 1 + 2 + 2 = 5 → clamp 4
    expect(computeAimCapacityForGoal(big, defaultConfig, owner)).toBe(4)
  })

  it('ceiling=1 で並列無効化 (旧挙動: 常に 1)', () => {
    const id = createPolityId('c', 3)
    const owner: DecisionSubjectRef = { kind: 'polity', id }
    const state = withPolity(makeEmptyV016State(), id, { treasury: 9999 })
    const cfg = { ...defaultConfig, aimParallelismCeiling: 1 }
    expect(computeAimCapacityForGoal(state, cfg, owner)).toBe(1)
  })
})

// 影響力個人中心化 Phase 2: 役職適格ゲート + 運動 beneficiary 選定
describe('isPolityRoleEligibleCandidate + selectMovementBeneficiary (Phase 2)', () => {
  const polityId = createPolityId('c', 0)
  const houseId = createHouseId('h', 0)
  const provinceId = createProvinceId('p', 0)
  const adultM = createPersonId('pe', 1)
  const adultM2 = createPersonId('pe', 2)

  function base() {
    let s = makeEmptyV016State()
    s = withProvince(s, provinceId, { nameKey: 'P0' })
    s = withHouse(s, houseId, { nameKey: 'H0', wealth: 100, memberIds: [adultM, adultM2] })
    s = withPerson(s, adultM, { nameKey: 'A', houseId, age: 40 })
    s = withPerson(s, adultM2, { nameKey: 'B', houseId, age: 35 })
    s = withPolity(s, polityId, { ownerHouseId: houseId, capitalProvinceId: provinceId })
    s = bindProvinceToHouseViaPolity(s, provinceId, polityId, houseId)
    return s
  }

  it('owner house の生存成人男性は役職適格', () => {
    const s = base()
    expect(isPolityRoleEligibleCandidate(s, defaultConfig, adultM, polityId)).toBe(true)
  })

  it('foothold の無い polity では不適格', () => {
    const s = base()
    const other = createPolityId('c', 9)
    expect(isPolityRoleEligibleCandidate(s, defaultConfig, adultM, other)).toBe(false)
  })

  it('子供 (young_adulthood 未満) は不適格', () => {
    let s = base()
    s = withPerson(s, adultM, { nameKey: 'A', houseId, age: 8, lifeStage: 'childhood' })
    expect(isPolityRoleEligibleCandidate(s, defaultConfig, adultM, polityId)).toBe(false)
  })

  it('selectMovementBeneficiary は適格メンバーから決定的に 1 人選ぶ', () => {
    const s = base()
    const chosen = selectMovementBeneficiary(s, defaultConfig, houseId, polityId)
    expect(chosen).toBeDefined()
    expect([adultM, adultM2]).toContain(chosen)
  })

  it('適格メンバーが居なければ undefined', () => {
    let s = base()
    // 全員 childhood にする
    s = withPerson(s, adultM, { nameKey: 'A', houseId, age: 8, lifeStage: 'childhood' })
    s = withPerson(s, adultM2, { nameKey: 'B', houseId, age: 6, lifeStage: 'childhood' })
    expect(selectMovementBeneficiary(s, defaultConfig, houseId, polityId)).toBeUndefined()
  })
})

// 影響力個人中心化 Phase 3b: 家 goal scoring に意志決定者の性格を反映
describe('scoreHouseGoalKind: decisionMaker personality (Phase 3b)', () => {
  const houseId = createHouseId('h', 0)
  const dm = createPersonId('pe', 0)

  function withDecisionMaker(ambition: number, caution: number) {
    let s = makeEmptyV016State()
    s = withHouse(s, houseId, { nameKey: 'H', memberIds: [dm], wealth: 50 })
    s = withPerson(s, dm, { nameKey: 'DM', houseId, traits: { ambition, caution } })
    s = createHouseShare(s, houseId, dm, 50) // 支配 share holder = 意志決定者
    return s
  }

  function scoreOf(state: ReturnType<typeof withDecisionMaker>, kind: string): number {
    return scoreHouseGoalKind(state, defaultConfig, houseId).find((g) => g.kind === kind)!.score
  }

  it('高 ambition の意志決定者は expand_power_base を押し上げる', () => {
    const high = scoreOf(withDecisionMaker(1.0, 0.5), 'expand_power_base')
    const low = scoreOf(withDecisionMaker(0.0, 0.5), 'expand_power_base')
    expect(high).toBeGreaterThan(low)
  })

  it('高 caution の意志決定者は preserve_power_base を押し上げる', () => {
    const high = scoreOf(withDecisionMaker(0.5, 1.0), 'preserve_power_base')
    const low = scoreOf(withDecisionMaker(0.5, 0.0), 'preserve_power_base')
    expect(high).toBeGreaterThan(low)
  })

  it('personAbilityEffectsEnabled=false で性格効果は無効', () => {
    const state = withDecisionMaker(1.0, 0.0)
    const cfg = { ...defaultConfig, personAbilityEffectsEnabled: false }
    const enabled = scoreHouseGoalKind(state, defaultConfig, houseId).find(
      (g) => g.kind === 'expand_power_base',
    )!.score
    const disabled = scoreHouseGoalKind(state, cfg, houseId).find(
      (g) => g.kind === 'expand_power_base',
    )!.score
    expect(enabled).not.toBe(disabled)
  })
})

// v0.66 関係性レイヤー §3.3: seize_holding のスコアリングに指導者の attitude
// (grudge = 負の affection / fear = 正の respect) を反映する。pickPolityAim は非公開で
// candidates 配列の score も外に出ないため、内部 score を直接比較する代わりに
// 「同一 seed の決定的 RNG (roll≈0) を使い、topN 加重ランダム抽選の勝者が
// スコア最大の候補と一致することを利用して、attitude 変化による勝者の入れ替わりを観測する」
// アプローチをとる (task-6-brief の fallback 指示に基づく)。
describe('pickAimForGoal: seize_holding grudge/fear scoring (v0.66 §3.3)', () => {
  const mainPolityId = createPolityId('c', 0)
  const mainHouseId = createHouseId('h', 0)
  const leaderId = createPersonId('pe', 0)
  const rivalAPolityId = createPolityId('c', 1)
  const rivalAHouseId = createHouseId('h', 1)
  const rivalALeaderId = createPersonId('pe', 1)
  const rivalBPolityId = createPolityId('c', 2)
  const rivalBHouseId = createHouseId('h', 2)
  const rivalBLeaderId = createPersonId('pe', 2)
  const mainProvinceId = createProvinceId('p', 0)
  const neighborAProvinceId = createProvinceId('p', 1)
  const neighborBProvinceId = createProvinceId('p', 2)

  // roll ≈ 0.00048 (mulberry32 first draw for this seed text) — near-zero, so in
  // pickPolityAim's weighted-random top-3 pick, the highest-scored candidate always wins
  // (its cumulative share is always > 0.0005 as long as it has any positive score).
  const DETERMINISTIC_SEED = 'test-seed-10'

  // v0.69: 戦力が互角だと期限内に奪いきれず候補から外れるため、作業の加算を増やして見込みを持たせる。
  const config = { ...defaultConfig, seizureTaskCompletionBonus: 100 }

  // main / rivalA / rivalB は完全に対称な house/polity 構成にする (同 rank・同 wealth・
  // 同一 ability profile の member 1 名ずつ) — calcPolityMilitaryPower が 3 polity で
  // 完全に一致し、seize_holding の "ownPower > targetPower * 1.1/1.25" ボーナスや
  // seize_weak_remote_holdings の副次候補が発生しない (attitude 以外の score 差を排除する)。
  function baseFixture(
    leaderAttitudes: Record<string, { affection: number; respect: number }> = {},
  ) {
    let s = makeEmptyV016State()
    s = withHouse(s, mainHouseId, { nameKey: 'Main' })
    s = withPolity(s, mainPolityId, { ownerHouseId: mainHouseId, rank: 2 })
    s = withHouse(s, rivalAHouseId, { nameKey: 'RivalA' })
    s = withPolity(s, rivalAPolityId, { ownerHouseId: rivalAHouseId, rank: 2 })
    s = withHouse(s, rivalBHouseId, { nameKey: 'RivalB' })
    s = withPolity(s, rivalBPolityId, { ownerHouseId: rivalBHouseId, rank: 2 })

    s = withProvince(s, mainProvinceId, {
      nameKey: 'Main',
      neighbors: [neighborAProvinceId, neighborBProvinceId],
    })
    s = bindProvinceToPolity(s, mainProvinceId, mainPolityId)

    s = withProvince(s, neighborAProvinceId, { nameKey: 'NeighborA', neighbors: [] })
    s = bindProvinceToPolity(s, neighborAProvinceId, rivalAPolityId)

    s = withProvince(s, neighborBProvinceId, { nameKey: 'NeighborB', neighbors: [] })
    s = bindProvinceToPolity(s, neighborBProvinceId, rivalBPolityId)

    s = withPerson(s, leaderId, { nameKey: 'Leader', houseId: mainHouseId, age: 40 })
    s = withPolityLeader(s, mainPolityId, leaderId)
    s = withPerson(s, rivalALeaderId, { nameKey: 'RivalALeader', houseId: rivalAHouseId, age: 40 })
    s = withPerson(s, rivalBLeaderId, { nameKey: 'RivalBLeader', houseId: rivalBHouseId, age: 40 })

    // leader の attitudes は withPerson 直後に上書き (attitudes は Partial<Person> overrides 経由)
    s = {
      ...s,
      persons: {
        ...s.persons,
        [leaderId]: { ...s.persons[leaderId]!, attitudes: leaderAttitudes },
      },
    }
    return s
  }

  function goalOf(state: ReturnType<typeof baseFixture>) {
    const goalId = createGoalId(0)
    const next = withGoal(
      state,
      goalId,
      { kind: 'polity', id: mainPolityId },
      'aggressive_expansion',
    )
    return { state: next, goal: next.goals[goalId]! }
  }

  function holdingIdOfProvince(state: ReturnType<typeof baseFixture>, provinceId: ProvinceId) {
    const province = state.provinces[provinceId]
    const hid = province?.holdingIds[0]
    if (!hid) throw new Error(`missing holding for province ${String(provinceId)}`)
    return hid
  }

  it('adds grudge bonus when the leader resents the target ruling house', () => {
    // Baseline: no attitude toward either rival house → identical base scores (tie, 40 each).
    // Stable sort keeps insertion order (neighborA processed before neighborB in
    // getPolityTerminalProvinceIds' province.neighbors loop) → A wins the tie.
    const baseline = goalOf(baseFixture())
    const baselinePick = pickAimForGoal(
      baseline.state,
      config,
      baseline.goal,
      createRng(DETERMINISTIC_SEED),
    )
    expect(baselinePick?.kind).toBe('seize_holding')
    expect(baselinePick?.target).toEqual({
      kind: 'holding',
      id: holdingIdOfProvince(baseline.state, neighborAProvinceId),
    })

    // Grudge toward rival B's ruling house (affection -50, deep hostile but below the feud
    // threshold -60 — feud would unlock the claim-exempt subjugate_polity candidate, v0.67)
    // adds seizureTargetGrudgeWeight(0.5) * 50 = 25 to B's score (40 → 65), flipping the
    // winner from A to B.
    const grudge = goalOf(
      baseFixture({ [houseAttitudeKey(rivalBHouseId)]: { affection: -50, respect: 0 } }),
    )
    const grudgePick = pickAimForGoal(
      grudge.state,
      config,
      grudge.goal,
      createRng(DETERMINISTIC_SEED),
    )
    expect(grudgePick?.kind).toBe('seize_holding')
    expect(grudgePick?.target).toEqual({
      kind: 'holding',
      id: holdingIdOfProvince(grudge.state, neighborBProvinceId),
    })
  })

  it('does not target a holding it cannot take before the deadline (v0.69)', () => {
    const { state, goal } = goalOf(baseFixture())
    const pick = pickAimForGoal(state, defaultConfig, goal, createRng(DETERMINISTIC_SEED))
    expect(pick?.kind).not.toBe('seize_holding')
  })

  it('subtracts fear penalty when the leader dreads the target', () => {
    // Grudge alone (affection -50) makes B win (score 65 > A's 40), as established above.
    const grudgeOnly = goalOf(
      baseFixture({ [houseAttitudeKey(rivalBHouseId)]: { affection: -50, respect: 0 } }),
    )
    const grudgeOnlyPick = pickAimForGoal(
      grudgeOnly.state,
      config,
      grudgeOnly.goal,
      createRng(DETERMINISTIC_SEED),
    )
    expect(grudgeOnlyPick?.target).toEqual({
      kind: 'holding',
      id: holdingIdOfProvince(grudgeOnly.state, neighborBProvinceId),
    })

    // Adding fear (respect 100) subtracts seizureTargetFearWeight(0.3) * 100 = 30, more than
    // canceling the grudge bonus (25) and dropping B's score to 35 (below A's baseline 40) —
    // the winner reverts to A, demonstrating the fear term's magnitude.
    const grudgeAndFear = goalOf(
      baseFixture({ [houseAttitudeKey(rivalBHouseId)]: { affection: -50, respect: 100 } }),
    )
    const combinedPick = pickAimForGoal(
      grudgeAndFear.state,
      config,
      grudgeAndFear.goal,
      createRng(DETERMINISTIC_SEED),
    )
    expect(combinedPick?.target).toEqual({
      kind: 'holding',
      id: holdingIdOfProvince(grudgeAndFear.state, neighborAProvinceId),
    })
  })
})

// v0.67 征服戦争 (design §2): findSubjugationTarget は「恨み + 圧倒的軍事優位
// (config.subjugationPowerRatio 倍) + 地理的接触」が揃ったときだけ標的を返すゲート。
// 法的口実 (Claim) の要否は恨みの深さで分かれる (2026-07-03 ユーザー決定):
//   feud (宿敵) = Claim 免除 — 宿怨単独で開戦事由 / hostile 止まり = Claim 必須。
// 各条件が欠けると undefined になることを個別に確認する。
describe('findSubjugationTarget (v0.67 征服戦争)', () => {
  const mainPolityId = createPolityId('c', 10)
  const mainHouseId = createHouseId('h', 10)
  const mainLeaderId = createPersonId('pe', 10)
  const targetHouseId = createHouseId('h', 11)
  const targetPolityId = createPolityId('c', 11)
  const mainProvinceId = createProvinceId('p', 10)
  const targetProvinceId = createProvinceId('p', 11)

  // rank: 2 → institutionalPowerFloorByRank[2] = 0 なので calcPolityMilitaryPower は
  // adminPower * polityAdminMilitaryFactor(0.3) にほぼ一致する (houses に manpower/wealth なし)。
  // mainAdminPower=100 → power=30 / targetAdminPower=1 → power=0.3 (比 100 倍) で
  // subjugationPowerRatio をどの設定値でも確実に超える「明確な優位」を作る。
  function baseFixture(
    overrides: {
      affection?: number
      targetOwnerHouseId?: HouseId
      mainAdminPower?: number
      targetAdminPower?: number
      withClaim?: boolean
    } = {},
  ) {
    const {
      affection = -30, // hostile (relationHostileAffectionThreshold = -25 以下)
      targetOwnerHouseId = targetHouseId,
      mainAdminPower = 100,
      targetAdminPower = 1,
      withClaim = true,
    } = overrides
    let s = makeEmptyV016State()
    s = withHouse(s, mainHouseId, { nameKey: 'Main' })
    s = withPolity(s, mainPolityId, {
      ownerHouseId: mainHouseId,
      rank: 2,
      adminPower: mainAdminPower,
    })
    s = withHouse(s, targetHouseId, { nameKey: 'Target' })
    s = withPolity(s, targetPolityId, {
      ownerHouseId: targetOwnerHouseId,
      rank: 2,
      adminPower: targetAdminPower,
    })

    s = withProvince(s, mainProvinceId, { nameKey: 'Main', neighbors: [targetProvinceId] })
    s = bindProvinceToPolity(s, mainProvinceId, mainPolityId)
    s = withProvince(s, targetProvinceId, { nameKey: 'Target', neighbors: [mainProvinceId] })
    s = bindProvinceToPolity(s, targetProvinceId, targetPolityId)

    s = withPerson(s, mainLeaderId, { nameKey: 'Leader', houseId: mainHouseId, age: 40 })
    s = withPolityLeader(s, mainPolityId, mainLeaderId)

    s = {
      ...s,
      persons: {
        ...s.persons,
        [mainLeaderId]: {
          ...s.persons[mainLeaderId]!,
          attitudes: { [houseAttitudeKey(targetHouseId)]: { affection, respect: 0 } },
        },
      },
    }

    if (withClaim) {
      const targetHoldingId = s.provinces[targetProvinceId]?.holdingIds[0]
      if (!targetHoldingId) throw new Error('missing target holding')
      const claimId = createClaimId(0)
      s = {
        ...s,
        claims: {
          ...s.claims,
          [claimId]: {
            id: claimId,
            holdingId: targetHoldingId,
            claimantPolityId: mainPolityId,
            origin: { kind: 'contract_dissolved', landContractId: createLandContractId(999) },
            strength: 1,
            createdWeek: 0,
            status: 'active',
          },
        },
        claimIndex: {
          byClaimant: {
            ...s.claimIndex.byClaimant,
            [mainPolityId as string]: [claimId],
          },
          byHolding: {
            ...s.claimIndex.byHolding,
            [targetHoldingId as string]: [claimId],
          },
        },
      }
    }
    return s
  }

  it('hostile + Claim + 圧倒的軍事優位 + 地理的接触が揃うと標的を返す', () => {
    const state = baseFixture()
    const result = findSubjugationTarget(state, defaultConfig, mainPolityId)
    expect(result?.targetPolityId).toBe(targetPolityId)
    expect(result?.score).toBeGreaterThan(60)
  })

  it('恨みが浅い (neutral) と undefined', () => {
    const state = baseFixture({ affection: -10 })
    const result = findSubjugationTarget(state, defaultConfig, mainPolityId)
    expect(result).toBeUndefined()
  })

  it('hostile 止まりで Claim が無いと undefined (法的口実必須)', () => {
    const state = baseFixture({ withClaim: false })
    const result = findSubjugationTarget(state, defaultConfig, mainPolityId)
    expect(result).toBeUndefined()
  })

  it('feud (宿敵) なら Claim 無しでも標的を返す — 宿怨単独で開戦事由 (2026-07-03 緩和)', () => {
    const state = baseFixture({ affection: -70, withClaim: false })
    const result = findSubjugationTarget(state, defaultConfig, mainPolityId)
    expect(result?.targetPolityId).toBe(targetPolityId)
    // score = 60 + seizureTargetGrudgeWeight(0.5) * 70 = 95
    expect(result?.score).toBeCloseTo(95)
  })

  it('軍事力比が subjugationPowerRatio 未満だと undefined', () => {
    // 比 1.0 (互角) は default 1.3 を含むあらゆる有意な閾値 (>1.0) を下回る
    const state = baseFixture({ mainAdminPower: 10, targetAdminPower: 10 })
    const result = findSubjugationTarget(state, defaultConfig, mainPolityId)
    expect(result).toBeUndefined()

    // 閾値を明示した境界確認: 比 2.0 は subjugationPowerRatio=1.3 を超え、3.0 には届かない
    const okState = baseFixture({ mainAdminPower: 20, targetAdminPower: 10 })
    expect(
      findSubjugationTarget(okState, { ...defaultConfig, subjugationPowerRatio: 1.3 }, mainPolityId)
        ?.targetPolityId,
    ).toBe(targetPolityId)
    expect(
      findSubjugationTarget(
        okState,
        { ...defaultConfig, subjugationPowerRatio: 3.0 },
        mainPolityId,
      ),
    ).toBeUndefined()
  })

  it('標的が同じ owner house (commonwealth 内) だと undefined', () => {
    const state = baseFixture({ targetOwnerHouseId: mainHouseId })
    const result = findSubjugationTarget(state, defaultConfig, mainPolityId)
    expect(result).toBeUndefined()
  })

  it('subjugationRequiredRelation: "feud" にすると hostile 止まりの相手は対象外', () => {
    const feudOnlyConfig = { ...defaultConfig, subjugationRequiredRelation: 'feud' as const }
    // affection -30 は hostile (feud 閾値 -60 には届かない)
    const state = baseFixture({ affection: -30 })
    const result = findSubjugationTarget(state, feudOnlyConfig, mainPolityId)
    expect(result).toBeUndefined()

    // feud (affection -70) なら 'feud' 限定でも対象になる
    const feudState = baseFixture({ affection: -70 })
    const feudResult = findSubjugationTarget(feudState, feudOnlyConfig, mainPolityId)
    expect(feudResult?.targetPolityId).toBe(targetPolityId)
  })

  it('複数標的が条件を満たすとき恨み最深 (affection 最小) を選ぶ', () => {
    const secondTargetHouseId = createHouseId('h', 12)
    const secondTargetPolityId = createPolityId('c', 9) // main(c-10)より小さい id にして順序を攪乱
    const secondTargetProvinceId = createProvinceId('p', 12)

    let s = baseFixture({ affection: -30 }) // targetPolityId(c-11) の恨みは浅め
    s = withHouse(s, secondTargetHouseId, { nameKey: 'Second' })
    s = withPolity(s, secondTargetPolityId, {
      ownerHouseId: secondTargetHouseId,
      rank: 2,
      adminPower: 1,
    })
    s = withProvince(s, secondTargetProvinceId, {
      nameKey: 'Second',
      neighbors: [mainProvinceId],
    })
    s = {
      ...s,
      provinces: {
        ...s.provinces,
        [mainProvinceId]: {
          ...s.provinces[mainProvinceId]!,
          neighbors: [...s.provinces[mainProvinceId]!.neighbors, secondTargetProvinceId],
        },
      },
    }
    s = bindProvinceToPolity(s, secondTargetProvinceId, secondTargetPolityId)

    const secondHoldingId = s.provinces[secondTargetProvinceId]?.holdingIds[0]
    if (!secondHoldingId) throw new Error('missing second target holding')
    const claimId = createClaimId(1)
    s = {
      ...s,
      claims: {
        ...s.claims,
        [claimId]: {
          id: claimId,
          holdingId: secondHoldingId,
          claimantPolityId: mainPolityId,
          origin: { kind: 'contract_dissolved', landContractId: createLandContractId(998) },
          strength: 1,
          createdWeek: 0,
          status: 'active',
        },
      },
      claimIndex: {
        byClaimant: {
          ...s.claimIndex.byClaimant,
          [mainPolityId as string]: [
            ...(s.claimIndex.byClaimant[mainPolityId as string] ?? []),
            claimId,
          ],
        },
        byHolding: {
          ...s.claimIndex.byHolding,
          [secondHoldingId as string]: [claimId],
        },
      },
      persons: {
        ...s.persons,
        [mainLeaderId]: {
          ...s.persons[mainLeaderId]!,
          attitudes: {
            ...s.persons[mainLeaderId]!.attitudes,
            [houseAttitudeKey(secondTargetHouseId)]: { affection: -50, respect: 0 }, // より深い恨み
          },
        },
      },
    }

    const result = findSubjugationTarget(s, defaultConfig, mainPolityId)
    expect(result?.targetPolityId).toBe(secondTargetPolityId)
  })

  it('複数標的の恨みが同値なら PolityId 昇順で決定的に選ぶ', () => {
    const secondTargetHouseId = createHouseId('h', 13)
    const secondTargetPolityId = createPolityId('c', 12) // targetPolityId(c-11) より後の id
    const secondTargetProvinceId = createProvinceId('p', 13)

    let s = baseFixture({ affection: -30 })
    s = withHouse(s, secondTargetHouseId, { nameKey: 'Second' })
    s = withPolity(s, secondTargetPolityId, {
      ownerHouseId: secondTargetHouseId,
      rank: 2,
      adminPower: 1,
    })
    s = withProvince(s, secondTargetProvinceId, {
      nameKey: 'Second',
      neighbors: [mainProvinceId],
    })
    s = {
      ...s,
      provinces: {
        ...s.provinces,
        [mainProvinceId]: {
          ...s.provinces[mainProvinceId]!,
          neighbors: [...s.provinces[mainProvinceId]!.neighbors, secondTargetProvinceId],
        },
      },
    }
    s = bindProvinceToPolity(s, secondTargetProvinceId, secondTargetPolityId)

    const secondHoldingId = s.provinces[secondTargetProvinceId]?.holdingIds[0]
    if (!secondHoldingId) throw new Error('missing second target holding')
    const claimId = createClaimId(1)
    s = {
      ...s,
      claims: {
        ...s.claims,
        [claimId]: {
          id: claimId,
          holdingId: secondHoldingId,
          claimantPolityId: mainPolityId,
          origin: { kind: 'contract_dissolved', landContractId: createLandContractId(998) },
          strength: 1,
          createdWeek: 0,
          status: 'active',
        },
      },
      claimIndex: {
        byClaimant: {
          ...s.claimIndex.byClaimant,
          [mainPolityId as string]: [
            ...(s.claimIndex.byClaimant[mainPolityId as string] ?? []),
            claimId,
          ],
        },
        byHolding: {
          ...s.claimIndex.byHolding,
          [secondHoldingId as string]: [claimId],
        },
      },
      persons: {
        ...s.persons,
        [mainLeaderId]: {
          ...s.persons[mainLeaderId]!,
          attitudes: {
            ...s.persons[mainLeaderId]!.attitudes,
            [houseAttitudeKey(secondTargetHouseId)]: { affection: -30, respect: 0 }, // 同値
          },
        },
      },
    }

    // targetPolityId = c-11, secondTargetPolityId = c-12 → 文字列昇順でも c-11 が先
    const result = findSubjugationTarget(s, defaultConfig, mainPolityId)
    expect(result?.targetPolityId).toBe(targetPolityId)
  })
})
