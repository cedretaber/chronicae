import type { TickContext } from './context'
import type { WarId, PolityId, HoldingId, SeizureProcessId } from '../types/ids'
import type { War, WarGoal, ChangeContractTaxRateWarGoal } from '../types/war'
import type { WorldState } from '../types/world'
import { getWarPrimaryAttacker, getWarPrimaryDefender } from '../mutations/warMutations'
import { isOrganizationActive } from '../selectors/organizationSelectors'
import { politiesShareOwnerHouse } from '../selectors/polityRelations'
import {
  applyLandContractTransferGoal,
  adjustLandContractTaxRate,
  eliminateContractFromChain,
} from '../mutations/landContractMutations'
import {
  getHoldingLandContractChain,
  getPolityTerminalProvinceIds,
  getProvinceHoldings,
} from '../selectors/landContractSelectors'
import { resolveLandContractDefaultState } from '../mutations/landContractDefaultMutations'
import { createClaimFromLostTerritoryMut } from '../mutations/claimMutations'
import { resolveSeizureSuccessMut, resolveSeizureFailureMut } from '../mutations/seizureMutations'
import { recordHostileActMut } from '../mutations/hostilityMutations'
import { applyPolityCapture } from '../mutations/polityCaptureMutations'
import {
  emitWarOutcome,
  emitWarEnded,
  emitPeaceSettlementApplied,
  emitPolityCaptured,
} from './warEvents'
import { emitSeizureSucceeded, emitSeizureFailed, emitClaimCreated } from './seizureClaimEvents'
import { spawnWarDamageCrisis } from './crisisSystem'
import { awardWarOutcomeCtx } from '../helpers/awardHelpers'
import { establishCommonwealth, suppressRevolt } from '../mutations/worldStructureMutations'
import { recordHostileActCtx, emitRelationTransitions } from './relationEvents'

// v0.34 §8 PeaceSettlementSystem
//
// active War の warScore が閾値に達したら終結させ、WarGoal を state に反映する。
//   warScore >= targetWarScore        → attacker_won (WarGoal 実行)
//   warScore <= -targetWarScore       → defender_won (status quo)
//   absoluteWeek-startedWeek >= maxWarDurationWeeks → white_peace (timeout, §8.2.1)
//
// dead-participant guard (§B advisor①): primary participant が missing/inactive な War は skip
//   (cancelOrphanedWarsSystem が cancelled 化する)。
//
// event 責務 (§8.6a): transfer は applyLandContractTransferGoal が LAND_CONTRACT_* を内部発行するので
//   PeaceSettlement では重複させない。tax は底層 mutation が event 無なので PEACE_SETTLEMENT_APPLIED を出す。

// War status / endedWeek の immutable patch。
function patchWar(ctx: TickContext, warId: WarId, patch: Partial<War>): TickContext {
  const war = ctx.state.wars[warId]
  if (!war) return ctx
  return {
    ...ctx,
    state: {
      ...ctx.state,
      wars: { ...ctx.state.wars, [warId]: { ...war, ...patch } },
    },
  }
}

// v0.66: war 決着の hostile act を当事者統治家の attitude に記録する (design §1.3)。
//   revolt (国内) と resolve_seizure war (applySeizureResolution が seizure act を記録する) は
//   呼び出し側でスキップする。
function recordWarOutcomeHostility(
  ctx: TickContext,
  war: War,
  kind: 'war_territory_lost' | 'war_defeated' | 'war_repelled',
): TickContext {
  const atk = getWarPrimaryAttacker(war)?.actor
  const def = getWarPrimaryDefender(war)?.actor
  if (atk?.kind !== 'polity' || def?.kind !== 'polity') return ctx
  return recordHostileActCtx(ctx, {
    kind,
    aggressorPolityId: atk.id,
    victimPolityId: def.id,
  })
}

// §8.2.1 / §8.8: 拮抗 timeout / WarGoal stale → 安全に白紙和平で終結。
function settleWhitePeace(ctx: TickContext, warId: WarId): TickContext {
  // v0.65: 白紙和平時に resolve_seizure WarGoal があれば押領を失敗処理する (設計 §2.6)
  const war = ctx.state.wars[warId]
  if (war) {
    const seizureGoal = war.warGoals.find((g) => g.kind === 'resolve_seizure')
    if (seizureGoal && seizureGoal.kind === 'resolve_seizure') {
      const sp = ctx.state.seizureProcesses[seizureGoal.seizureProcessId]
      if (sp && sp.status === 'contested') {
        ctx = applySeizureResolution(ctx, seizureGoal.seizureProcessId, false)
      }
    }
  }
  const next = patchWar(ctx, warId, { status: 'white_peace', endedWeek: ctx.state.absoluteWeek })
  const w = next.state.wars[warId]
  // v0.44 §8: 終結時に指揮官へ経験を付与 (white_peace は評判なし)
  return w ? awardWarOutcomeCtx(emitWarEnded(next, w), w) : next
}

// §8.4 defender 勝利 → status quo (WarGoal 不実行)。revolt の場合は suppressRevolt を実行。
function settleDefenderWon(ctx: TickContext, warId: WarId): TickContext {
  const war = ctx.state.wars[warId]
  if (!war) return ctx

  // v0.39: revolt War → suppression
  const revoltGoal = war.warGoals.find((g) => g.kind === 'popular_revolt_independence')
  if (revoltGoal && revoltGoal.kind === 'popular_revolt_independence') {
    const result = suppressRevolt(ctx, {
      commonwealthPolityId: revoltGoal.commonwealthPolityId,
      revoltDefaultIds: revoltGoal.revoltDefaultIds,
      holdingIds: revoltGoal.holdingIds,
    })
    let next = result.ok ? result.value.ctx : ctx
    next = patchWar(next, warId, { status: 'defender_won', endedWeek: next.state.absoluteWeek })
    const w = next.state.wars[warId]
    // v0.44 §8: 勝者 = defender 側に成功評価
    return w ? awardWarOutcomeCtx(emitWarOutcome(next, w, false), w) : next
  }

  // v0.65 押領: defender won = 押領 aggressor 勝利 = 押領成功
  const seizureGoal = war.warGoals.find((g) => g.kind === 'resolve_seizure')
  if (seizureGoal && seizureGoal.kind === 'resolve_seizure') {
    const sp = ctx.state.seizureProcesses[seizureGoal.seizureProcessId]
    if (!sp || sp.status !== 'contested') return settleWhitePeace(ctx, warId)
    const successState = applySeizureResolution(ctx, seizureGoal.seizureProcessId, true)
    let next2 = patchWar(successState, warId, {
      status: 'defender_won',
      endedWeek: successState.state.absoluteWeek,
    })
    const w2 = next2.state.wars[warId]
    if (w2) next2 = awardWarOutcomeCtx(emitWarOutcome(next2, w2, false), w2)
    return next2
  }

  const withHostility = recordWarOutcomeHostility(ctx, war, 'war_repelled')
  const next = patchWar(withHostility, warId, {
    status: 'defender_won',
    endedWeek: withHostility.state.absoluteWeek,
  })
  const w = next.state.wars[warId]
  return w ? awardWarOutcomeCtx(emitWarOutcome(next, w, false), w) : next
}

// §8.6: tax goal を適用する。底層 mutation は event を発行しない。
//   contract が stale (消失 / holdingId 不一致) なら applied:false を返し、呼び出し側が white_peace に倒す。
function applyTaxGoal(
  ctx: TickContext,
  goal: ChangeContractTaxRateWarGoal,
  defenderPolityId: PolityId | undefined,
): { ctx: TickContext; applied: boolean } {
  const result = applyTaxGoalCore(ctx, goal, defenderPolityId)
  // v0.53 Phase 4: enforce_land_contract_default 由来の勝利は、税率適用後に対象 default を resolved にする。
  if (result.applied && goal.resolvesLandContractDefaultId !== undefined) {
    const nextState = resolveLandContractDefaultState(
      result.ctx.state,
      goal.resolvesLandContractDefaultId,
    )
    return { ctx: { ...result.ctx, state: nextState }, applied: true }
  }
  return result
}

function applyTaxGoalCore(
  ctx: TickContext,
  goal: ChangeContractTaxRateWarGoal,
  defenderPolityId: PolityId | undefined,
): { ctx: TickContext; applied: boolean } {
  const config = ctx.config
  const state = ctx.state
  const contract = state.landContracts[goal.landContractId]
  if (!contract || contract.holdingId !== goal.holdingId) return { ctx, applied: false }

  const newRate = goal.newTaxRateToGrantor
  // v0.53 Phase 4: enforce_land_contract_default 由来 (resolvesLandContractDefaultId あり) は
  //   契約の「復元」が目的。境界税率でも eliminate せず税率調整のみ (default 解消は wrapper が行う)。
  const isEnforceRestore = goal.resolvesLandContractDefaultId !== undefined
  // 通常の税率変更。
  if (
    isEnforceRestore ||
    (newRate > config.taxRevisionMinRate && newRate < config.taxRevisionMaxRate)
  ) {
    return {
      ctx: { ...ctx, state: adjustLandContractTaxRate(state, goal.landContractId, newRate) },
      applied: true,
    }
  }
  // 境界値 → 契約排除 (既存 conflictResolution の縮小分岐を踏襲)。
  const isReduction = newRate <= config.taxRevisionMinRate
  if (isReduction) {
    // grantor 側 (defender) の非 root 契約を排除する。
    const chain = getHoldingLandContractChain(state, goal.holdingId)
    const grantorContract = defenderPolityId
      ? chain.find((c) => c.granteePolityId === defenderPolityId && !c.rootAuthorityId)
      : undefined
    if (grantorContract) {
      const inherited = grantorContract.terms.taxRateToGrantor
      return {
        ctx: { ...ctx, state: eliminateContractFromChain(state, grantorContract.id, inherited) },
        applied: true,
      }
    }
    // §8.8: 除去対象 (defender の非 root 契約) が chain に無い → 構造変化を起こせない。
    //   旧実装は applied:true を返して「勝利＝契約解除」と記録していたが、実際には何も変わらず、
    //   同一 holding への解除戦争が無限再発する原因だった (overlord 契約が既に除去済み /
    //   overlord が主権者で除去不能なケース)。applied:false で white_peace に倒し、偽の
    //   「土地契約が解除された」イベントを出さない (主因の抑止は §6.69 の aim 発火ゲート)。
    return { ctx, applied: false }
  }
  // 増加境界 → 対象契約を排除 (lower elimination)。
  return {
    ctx: { ...ctx, state: eliminateContractFromChain(state, goal.landContractId) },
    applied: true,
  }
}

// v0.65 Task9: 押領の戦争決着。immutable ctx パターンから mutable Mut を呼ぶための clone wrapper。
//   success=true → resolveSeizureSuccessMut (土地移転 + Claim 生成)
//   success=false → resolveSeizureFailureMut (押領撤回)
function applySeizureResolution(
  ctx: TickContext,
  seizureProcessId: SeizureProcessId,
  success: boolean,
): TickContext {
  const state = ctx.state
  const draft: WorldState = {
    ...state,
    // v0.66: recordHostileActMut が当事者統治家成員の attitudes を書き込む
    persons: { ...state.persons },
    seizureProcesses: { ...state.seizureProcesses },
    seizureProcessIndex: {
      byHolding: { ...state.seizureProcessIndex.byHolding },
      byAggressor: { ...state.seizureProcessIndex.byAggressor },
      byDefender: { ...state.seizureProcessIndex.byDefender },
    },
    holdings: { ...state.holdings },
    claims: { ...state.claims },
    claimIndex: {
      byClaimant: { ...state.claimIndex.byClaimant },
      byHolding: { ...state.claimIndex.byHolding },
    },
    nextClaimId: state.nextClaimId,
    projects: { ...state.projects },
    projectIndex: { ...state.projectIndex },
    landContracts: { ...state.landContracts },
    landContractIndex: {
      ...state.landContractIndex,
      byGranteePolity: { ...state.landContractIndex.byGranteePolity },
      byParent: { ...state.landContractIndex.byParent },
      byHolding: { ...state.landContractIndex.byHolding },
    },
    holdingTerminalPolityCache: { ...state.holdingTerminalPolityCache },
  }
  const process = state.seizureProcesses[seizureProcessId]
  if (success) {
    const claimId = resolveSeizureSuccessMut(
      draft,
      ctx.config,
      seizureProcessId,
      state.absoluteWeek,
    )
    let nextCtx: TickContext = { ...ctx, state: draft }
    if (process) nextCtx = emitSeizureSucceeded(nextCtx, process)
    const claim = claimId ? draft.claims[claimId] : undefined
    if (claim) nextCtx = emitClaimCreated(nextCtx, claim)
    // v0.66: 押領成功を当事者統治家の attitude に記録する (design §1.3 分類表)。
    const successTransitions = process
      ? recordHostileActMut(draft, ctx.config, {
          kind: 'seizure_succeeded',
          aggressorPolityId: process.aggressorPolityId,
          victimPolityId: process.defenderPolityId,
        })
      : []
    return emitRelationTransitions(nextCtx, successTransitions)
  }
  resolveSeizureFailureMut(draft, seizureProcessId)
  let nextCtx: TickContext = { ...ctx, state: draft }
  if (process) nextCtx = emitSeizureFailed(nextCtx, process)
  // v0.66: 押領失敗 (撃退) を当事者統治家の attitude に記録する。
  const failureTransitions = process
    ? recordHostileActMut(draft, ctx.config, {
        kind: 'seizure_repelled',
        aggressorPolityId: process.aggressorPolityId,
        victimPolityId: process.defenderPolityId,
      })
    : []
  return emitRelationTransitions(nextCtx, failureTransitions)
}

// v0.65 Claim §Task4: 戦争で領地を失った側 (旧 holder) に war_loss Claim を生成する。
//   このファイルは mutable draft パターンではなく immutable ctx.state 更新なので、
//   claims/claimIndex/nextClaimId の slice をここで clone してから Mut 呼び出しに渡す
//   ([[project_mutable_draft_writeback_slices]])。
function addWarLossClaim(
  ctx: TickContext,
  claimantPolityId: PolityId,
  holdingId: HoldingId,
  warId: WarId,
): TickContext {
  const state = ctx.state
  const nextState: WorldState = {
    ...state,
    claims: { ...state.claims },
    claimIndex: {
      byClaimant: { ...state.claimIndex.byClaimant },
      byHolding: { ...state.claimIndex.byHolding },
    },
    nextClaimId: state.nextClaimId,
  }
  const claimId = createClaimFromLostTerritoryMut(
    nextState,
    ctx.config,
    claimantPolityId,
    holdingId,
    { kind: 'war_loss', warId },
    ctx.config.claimWarLossStrength,
    state.absoluteWeek,
  )
  let nextCtx: TickContext = { ...ctx, state: nextState }
  const claim = nextState.claims[claimId]
  if (claim) nextCtx = emitClaimCreated(nextCtx, claim)
  return nextCtx
}

// §8.3 / §8.5 / §8.6: attacker 勝利 → WarGoal を実行 (失敗時は §8.8 stale 安全終結)。
function settleAttackerWon(ctx: TickContext, warId: WarId): TickContext {
  const war = ctx.state.wars[warId]
  if (!war) return ctx
  const goal = war.warGoals[0]
  const absoluteWeek = ctx.state.absoluteWeek

  if (!goal) {
    const next = patchWar(ctx, warId, { status: 'attacker_won', endedWeek: absoluteWeek })
    const w = next.state.wars[warId]
    return w ? awardWarOutcomeCtx(emitWarOutcome(next, w, true), w) : next
  }

  if (goal.kind === 'transfer_land_contract') {
    const r = applyLandContractTransferGoal(ctx, {
      holdingId: goal.holdingId,
      fromPolityId: goal.fromPolityId,
      toPolityId: goal.toPolityId,
      reason: 'war',
    })
    if (!r.ok) {
      // §8.8: fromPolity が現 grantee と不一致など → stale 安全終結。
      return settleWhitePeace(ctx, warId)
    }
    // transfer 経路は mutation が LAND_CONTRACT_CONQUERED 等を内部発行済み (重複させない)。
    // v0.65 Claim §Task4: 旧 holder (敗者) に war_loss Claim を残す。
    const withClaim = addWarLossClaim(r.value.ctx, goal.fromPolityId, goal.holdingId, war.id)
    const withHostility = recordWarOutcomeHostility(withClaim, war, 'war_territory_lost')
    let next = patchWar(withHostility, warId, {
      status: 'attacker_won',
      endedWeek: withHostility.state.absoluteWeek,
    })
    const w = next.state.wars[warId]
    if (w) next = awardWarOutcomeCtx(emitWarOutcome(next, w, true), w)
    // v0.48 Phase B (§5.2): 領地移転 (transfer goal) 完了後に戦災 Crisis を spawn する。
    //   owner = 新支配 polity (goal.toPolityId)。transfer 後に呼ぶことで holdingTerminalPolityCache が
    //   更新済み = 旧 owner を掴まない (B2)。tax/popular_revolt goal では領地移転がないので付与しない。
    next = spawnWarDamageCrisis(next, goal.holdingId, goal.toPolityId, warId)
    return next
  }

  if (goal.kind === 'popular_revolt_independence') {
    const result = establishCommonwealth(ctx, {
      commonwealthPolityId: goal.commonwealthPolityId,
      revoltDefaultIds: goal.revoltDefaultIds,
      leaderPersonId: goal.leaderPersonId,
    })
    if (!result.ok) return settleWhitePeace(ctx, warId)
    let next = patchWar(result.value.ctx, warId, {
      status: 'attacker_won',
      endedWeek: result.value.ctx.state.absoluteWeek,
    })
    const w = next.state.wars[warId]
    if (w) next = awardWarOutcomeCtx(emitWarOutcome(next, w, true), w)
    return next
  }

  if (goal.kind === 'resolve_seizure') {
    // v0.65 押領: war attacker = 押領 defender (外交劇 initiator)。attacker won = 押領阻止。
    const sp = ctx.state.seizureProcesses[goal.seizureProcessId]
    if (!sp || sp.status !== 'contested') return settleWhitePeace(ctx, warId)
    const failState = applySeizureResolution(ctx, goal.seizureProcessId, false)
    let next = patchWar(failState, warId, { status: 'attacker_won', endedWeek: absoluteWeek })
    const w = next.state.wars[warId]
    if (w) next = awardWarOutcomeCtx(emitWarOutcome(next, w, true), w)
    return next
  }

  if (goal.kind === 'subjugate_polity') {
    // v0.67 征服戦争: 圧勝 = Polity 奪取。hostility 記録は ownerHouse 差し替えの前
    // (victim writer = 旧統治家成員。design §5/§8)。capture 失敗時は withHostility を捨て
    // 元の ctx から白紙和平 (恨みだけ書いて奪取しない、を防ぐ)。
    const withHostility = recordHostileActCtx(ctx, {
      kind: 'polity_captured',
      aggressorPolityId: goal.attackerPolityId,
      victimPolityId: goal.targetPolityId,
    })
    const captured = applyPolityCapture(withHostility.state, {
      targetPolityId: goal.targetPolityId,
      winnerPolityId: goal.attackerPolityId,
    })
    if (!captured.ok) return settleWhitePeace(ctx, warId)
    let next: TickContext = { ...withHostility, state: captured.value.state }
    next = emitPolityCaptured(next, {
      targetPolityId: goal.targetPolityId,
      winnerPolityId: goal.attackerPolityId,
      oldOwnerHouseId: captured.value.oldOwnerHouseId,
      mode: 'war_victory',
    })
    next = patchWar(next, warId, { status: 'attacker_won', endedWeek: next.state.absoluteWeek })
    const w = next.state.wars[warId]
    if (w) next = awardWarOutcomeCtx(emitWarOutcome(next, w, true), w)
    return next
  }

  // change_contract_tax_rate
  const defActor = getWarPrimaryDefender(war)?.actor
  const defenderPolityId = defActor?.kind === 'polity' ? defActor.id : undefined
  const { ctx: appliedCtx, applied } = applyTaxGoal(ctx, goal, defenderPolityId)
  if (!applied) {
    // §8.8: contract stale → 安全終結。
    return settleWhitePeace(ctx, warId)
  }
  const appliedWithHostility = recordWarOutcomeHostility(appliedCtx, war, 'war_defeated')
  let next = patchWar(appliedWithHostility, warId, {
    status: 'attacker_won',
    endedWeek: appliedWithHostility.state.absoluteWeek,
  })
  const w = next.state.wars[warId]
  if (w) {
    next = emitWarOutcome(next, w, true)
    // §8.6a / §12.5: tax 経路は底層 mutation が event を出さないため必ずここで発行。
    next = emitPeaceSettlementApplied(next, w, goal)
    next = awardWarOutcomeCtx(next, w)
  }
  return next
}

// §8.8: active War の WarGoal が参照する holding / polity / landContract が消えたら stale。
//   integrity §14.5 の active-War 存在検査と同条件にし、stale War を timeout 前に白紙和平で終結させる。
//   v0.35: per-tick drift 撤廃で互角戦が ~maxWarDurationWeeks 長期化するため、その間に別システムが
//   landContract を再構成すると stale active War が integrity を踏む。これを能動的に解消する。
// export: 単体テスト (subjugationWarGoal.test.ts) から直接呼べるようにする。
export function isWarGoalRefStale(state: WorldState, goal: WarGoal): boolean {
  if (goal.kind === 'transfer_land_contract') {
    return (
      !state.holdings[goal.holdingId] ||
      !state.polities[goal.fromPolityId] ||
      !state.polities[goal.toPolityId]
    )
  }
  if (goal.kind === 'popular_revolt_independence') {
    return (
      !state.polities[goal.commonwealthPolityId] ||
      !state.polities[goal.originalHolderPolityId] ||
      goal.holdingIds.some((hid) => !state.holdings[hid])
    )
  }
  if (goal.kind === 'resolve_seizure') {
    const sp = state.seizureProcesses[goal.seizureProcessId]
    return (
      !state.holdings[goal.holdingId] ||
      !state.polities[goal.aggressorPolityId] ||
      !state.polities[goal.defenderPolityId] ||
      !sp ||
      sp.status !== 'contested'
    )
  }
  if (goal.kind === 'subjugate_polity') {
    const target = state.polities[goal.targetPolityId]
    return (
      !target ||
      !state.polities[goal.attackerPolityId] ||
      // 全土喪失で称号化した Polity の奪取は無意味 → stale (白紙和平で安全終結)
      target.territorialStatus === 'titular' ||
      target.ownerHouseId === undefined
    )
  }
  const contract = state.landContracts[goal.landContractId]
  return (
    !state.holdings[goal.holdingId] ||
    !contract ||
    (contract.holdingId as string) !== (goal.holdingId as string)
  )
}

export function runPeaceSettlementSystem(ctx: TickContext): TickContext {
  const config = ctx.config
  const activeWarIds = Object.keys(ctx.state.wars)
    .sort()
    .filter((id) => ctx.state.wars[id as WarId]?.status === 'active')
  if (activeWarIds.length === 0) return ctx

  let next = ctx
  for (const idStr of activeWarIds) {
    const wid = idStr as WarId
    const war = next.state.wars[wid]
    if (!war || war.status !== 'active') continue

    const atk = getWarPrimaryAttacker(war)?.actor
    const def = getWarPrimaryDefender(war)?.actor
    if (!atk || !def) continue
    if (!isOrganizationActive(next.state, atk) || !isOrganizationActive(next.state, def)) continue

    // §8.8: WarGoal が stale (参照先消失) なら warScore/timeout を待たず白紙和平で安全終結する。
    if (war.warGoals.some((g) => isWarGoalRefStale(next.state, g))) {
      next = settleWhitePeace(next, wid)
      continue
    }

    // v0.45.2 同家戦争防止ゲート: 開戦後に相続・征服等で両 primary の支配家が同一に
    //   収束した war は白紙和平で能動終結する (stale → white_peace の相似形)。
    //   開戦時の同家ペアは aim/play/war 化の各ゲートで弾かれるため、ここは mid-war 収束専用。
    if (
      atk.kind === 'polity' &&
      def.kind === 'polity' &&
      politiesShareOwnerHouse(next.state, atk.id, def.id)
    ) {
      next = settleWhitePeace(next, wid)
      continue
    }

    // v0.39: revolt War — leader 死亡で即 defender 勝利
    let leaderDied = false
    for (const goal of war.warGoals) {
      if (goal.kind === 'popular_revolt_independence') {
        const leader = next.state.persons[goal.leaderPersonId]
        if (!leader || !leader.alive) {
          leaderDied = true
          break
        }
      }
    }
    if (leaderDied) {
      next = settleDefenderWon(next, wid)
      continue
    }

    const absoluteWeek = next.state.absoluteWeek
    if (war.warScore >= war.targetWarScore) {
      next = settleAttackerWon(next, wid)
    } else if (war.warScore <= -war.targetWarScore) {
      next = settleDefenderWon(next, wid)
    } else if (absoluteWeek - war.startedWeek >= config.maxWarDurationWeeks) {
      const subjugationGoal = war.warGoals.find((g) => g.kind === 'subjugate_polity')
      if (
        subjugationGoal &&
        subjugationGoal.kind === 'subjugate_polity' &&
        war.warScore >= config.subjugationPartialScoreFloor
      ) {
        next = settleSubjugationPartialCession(next, wid, subjugationGoal)
      } else {
        next = settleWhitePeace(next, wid)
      }
    }
  }
  return next
}

// v0.67 征服戦争 (design §6): 期限切れ時の部分割譲。floor(warScore / floor) 個の holding を
//   Claim 優先 → weight 降順 → HoldingId 昇順で選び、planLandContractTransfer が err の
//   holding はスキップ (rank 不変式・並行戦争によるチェーン変化に対して決着時逐次判定)。
//   1 件も移転できなければ白紙和平に退化する。
function settleSubjugationPartialCession(
  ctx: TickContext,
  warId: WarId,
  goal: Extract<WarGoal, { kind: 'subjugate_polity' }>,
): TickContext {
  const war = ctx.state.wars[warId]
  if (!war) return ctx
  const config = ctx.config
  const loserId = goal.targetPolityId
  const winnerId = goal.attackerPolityId
  const count = Math.floor(war.warScore / config.subjugationPartialScoreFloor)
  if (count <= 0) return settleWhitePeace(ctx, warId)

  // 候補列挙: 敗者の terminal holding (決定的順序)
  const candidates: { holdingId: HoldingId; hasClaim: boolean; weight: number }[] = []
  for (const pid of getPolityTerminalProvinceIds(ctx.state, loserId)) {
    for (const h of getProvinceHoldings(ctx.state, pid)) {
      if ((ctx.state.holdingTerminalPolityCache[h.id] as string) !== (loserId as string)) continue
      const hasClaim = (ctx.state.claimIndex.byHolding[h.id as string] ?? []).some((cid) => {
        const c = ctx.state.claims[cid]
        return c && c.status === 'active' && (c.claimantPolityId as string) === (winnerId as string)
      })
      candidates.push({ holdingId: h.id, hasClaim, weight: h.weight })
    }
  }
  candidates.sort((a, b) => {
    if (a.hasClaim !== b.hasClaim) return a.hasClaim ? -1 : 1
    if (a.weight !== b.weight) return b.weight - a.weight
    return (a.holdingId as string) < (b.holdingId as string) ? -1 : 1
  })

  let next = ctx
  const transferred: HoldingId[] = []
  for (const cand of candidates) {
    if (transferred.length >= count) break
    const r = applyLandContractTransferGoal(next, {
      holdingId: cand.holdingId,
      fromPolityId: loserId,
      toPolityId: winnerId,
      reason: 'war',
    })
    if (!r.ok) continue // rank 不変式等で移転不能 → スキップ (design §6)
    next = r.value.ctx
    next = addWarLossClaim(next, loserId, cand.holdingId, warId)
    transferred.push(cand.holdingId)
  }
  if (transferred.length === 0) return settleWhitePeace(ctx, warId)

  next = recordWarOutcomeHostility(next, war, 'war_territory_lost')
  next = patchWar(next, warId, { status: 'attacker_won', endedWeek: next.state.absoluteWeek })
  const w = next.state.wars[warId]
  if (w) next = awardWarOutcomeCtx(emitWarOutcome(next, w, true), w)
  const firstHolding = transferred[0]
  if (firstHolding) next = spawnWarDamageCrisis(next, firstHolding, winnerId, warId)
  return next
}

// §8.8 stale WarGoal sweep【必須・weekly】
//   runPeaceSettlementSystem は intervalWeeks:4 のため年末 integrity tick (absoluteWeek ≡ 47 mod 48)
//   には走らない。week 45〜47 に consistency 系 (polityOwnerConsistencySystem 等, weekly) が
//   landContract を consolidation で消すと、active War の WarGoal が stale 化したまま次の
//   peaceSettlement (翌年 week 0) を待たず年末 integrity §14.5 を踏む。
//   cancelOrphanedWarsSystem (extinct polity ref) と同型に、stale goal ref を weekly に白紙和平で
//   解消し年末 tick をカバーする。配置は consistency 系の後 (削除後の状態を見る)。
export function runStaleWarGoalSweepSystem(ctx: TickContext): TickContext {
  const activeWarIds = Object.keys(ctx.state.wars)
    .sort()
    .filter((id) => ctx.state.wars[id as WarId]?.status === 'active')
  if (activeWarIds.length === 0) return ctx

  let next = ctx
  for (const idStr of activeWarIds) {
    const wid = idStr as WarId
    const war = next.state.wars[wid]
    if (!war || war.status !== 'active') continue
    // primary inactive な War は cancelOrphanedWarsSystem が cancelled 化済み (本 system の前段)。
    const atk = getWarPrimaryAttacker(war)?.actor
    const def = getWarPrimaryDefender(war)?.actor
    if (!atk || !def) continue
    if (!isOrganizationActive(next.state, atk) || !isOrganizationActive(next.state, def)) continue
    if (war.warGoals.some((g) => isWarGoalRefStale(next.state, g))) {
      next = settleWhitePeace(next, wid)
    }
  }
  return next
}
