import type { TickContext } from './context'
import type { WorldState } from '../types/world'
import type {
  DiplomaticPlay,
  DiplomaticPlayStatus,
  DiplomaticPlayTerminalOutcome,
  DiplomaticPlaySupporter,
} from '../types/diplomaticPlay'
import type { DiplomaticPlayId, PolityId, WarId } from '../types/ids'
import type { War, WarGoal, WarSideKey } from '../types/war'
import {
  createWar,
  createWarGoalFromDiplomaticPlay,
  type WarSupporterInput,
} from '../mutations/warMutations'
import { planSeizureTransfer } from '../selectors/seizureSelectors'
import { canTransferLandContract } from '../mutations/landContractMutations'
import { arePartiesOfLandContract } from '../selectors/landContractSelectors'
import { emitWarDeclared, emitWarAverted, emitWarParticipantJoined } from './warEvents'
import { estimateAttackerWinChance } from '../selectors/warEstimateSelectors'
import { calcGeneralDeclareThreshold } from '../selectors/personAbilityEffects'
import { isPolityInActiveWar } from '../selectors/diplomaticSupportSelectors'
import { organizationKey } from '../selectors/organizationSelectors'
import { politiesShareOwnerHouse } from '../selectors/polityRelations'
import { createLogger } from '../debug/logger'
import type { OrganizationRef } from '../types/office'
import { recordHostileActMut, type RelationTransition } from '../mutations/hostilityMutations'
import { emitRelationTransitions } from './relationEvents'

// v0.34 §6 WarCreationSystem
//
// status === 'escalated' な land_claim / contract_tax_revision の DiplomaticPlay を War entity に変換する。
// revolt_negotiation は触らない (legacy runConflictResolutionSystem が即時解決する。§6.2.1 kind-gate)。
//
// 二重処理防止は順序依存ではなく kind-gate で保証する (§11.3):
//   WarCreationSystem → land_claim / contract_tax_revision のみ
//   runConflictResolutionSystem → revolt_negotiation のみ
//
// War 化できなかった escalated play (dedup / 変換不能 / 非 polity) は cancelled に倒す。
// escalated のまま残すと cleanupTerminalDiplomacy が terminal しか消さず無限蓄積するため (§6.2.3/§6.2.4)。

function setPlayStatusMut(
  ws: WorldState,
  playId: DiplomaticPlayId,
  status: DiplomaticPlayStatus,
  terminalOutcome: DiplomaticPlayTerminalOutcome,
): void {
  const play = ws.diplomaticPlays[playId]
  if (play) ws.diplomaticPlays[playId] = { ...play, status, terminalOutcome }
}

// §6.2.4: 同一 issue を対象とする active War が既に存在するか。
//   warIndex は holding/contract 索引を持たないため active War を線形 scan する (件数が少なく問題なし)。
function hasActiveWarForIssue(ws: WorldState, play: DiplomaticPlay): boolean {
  const issue = play.issue
  if (!issue) return false
  for (const wid of Object.keys(ws.wars)) {
    const w = ws.wars[wid as WarId]
    if (!w || w.status !== 'active') continue
    for (const g of w.warGoals) {
      if (
        issue.kind === 'land_claim' &&
        g.kind === 'transfer_land_contract' &&
        g.holdingId === issue.holdingId
      ) {
        return true
      }
      if (
        issue.kind === 'contract_tax_revision' &&
        g.kind === 'change_contract_tax_rate' &&
        g.landContractId === issue.landContractId
      ) {
        return true
      }
      // v0.67 征服戦争: subjugation issue の重複開戦防止 (Task 2 で先送りされていた分岐)。
      if (
        issue.kind === 'subjugation' &&
        g.kind === 'subjugate_polity' &&
        g.targetPolityId === issue.targetPolityId
      ) {
        return true
      }
      if (
        issue.kind === 'seizure_ultimatum' &&
        g.kind === 'resolve_seizure' &&
        g.seizureProcessId === issue.seizureProcessId
      ) {
        return true
      }
    }
  }
  return false
}

// v0.43 §10.3a: War 化時の supporter 再検証 (copy filter)。
//   supporter 追加時の §8.1 exclude は追加時点の検査にすぎないため、コピー直前に再検証する。
//   acceptedKeys は primary 2 件で初期化し、採用順に追記する (両 side 跨ぎ・primary 重複を防ぐ)。
//   落ちた supporter は無音 (宣言イベントは取り消さない — §10.3a)。
function collectWarSupporters(
  ws: WorldState,
  supporters: DiplomaticPlaySupporter[],
  acceptedKeys: Set<string>,
  oppositePrimaryPolityId: PolityId,
): WarSupporterInput[] {
  const result: WarSupporterInput[] = []
  for (const s of supporters) {
    if (s.actor.kind !== 'polity') continue
    const key = organizationKey(s.actor)
    if (acceptedKeys.has(key)) continue
    if (ws.polities[s.actor.id]?.active !== true) continue
    if (isPolityInActiveWar(ws, s.actor.id)) continue
    // v0.45.2 同家戦争防止ゲート: 反対側 primary と同じ支配家の polity は参戦させない
    //   (家が自分の polity への攻撃に加担する不自然の防止)。
    if (politiesShareOwnerHouse(ws, s.actor.id, oppositePrimaryPolityId)) continue
    acceptedKeys.add(key)
    result.push({ actor: s.actor })
  }
  return result
}

// 税率改定の war goal なら、両当事者が今も対象契約の受け手と直接の与え手であること。他の goal は常に true。
// peaceSettlementSystem の stale 判定と共有する。
export function areTaxGoalPartiesCurrent(
  ws: WorldState,
  goal: WarGoal,
  attackerPolityId: PolityId,
  defenderPolityId: PolityId,
): boolean {
  if (goal.kind !== 'change_contract_tax_rate') return true
  return arePartiesOfLandContract(ws, goal.landContractId, attackerPolityId, defenderPolityId)
}

// §14.5 integrity 前提を満たすか (満たさない WarGoal で War を作ると integrity throw するため事前に弾く)。
// export: 単体テスト (subjugationWarGoal.test.ts) から直接呼べるようにする (canTransferLandContract と同じ理由)。
export function isWarGoalApplicable(ws: WorldState, goal: WarGoal): boolean {
  if (goal.requiredWarScore <= 0) return false
  if (goal.kind === 'transfer_land_contract') {
    if (!ws.holdings[goal.holdingId]) return false
    if (goal.fromPolityId === goal.toPolityId) return false
    const from = ws.polities[goal.fromPolityId]
    const to = ws.polities[goal.toPolityId]
    if (!from || !from.active || !to || !to.active) return false
    // §6.5: warScore で勝っても feudal chain の rank invariant を満たせない transfer は
    //   settleAttackerWon が適用できず白紙和平に倒れ、同じ戦争を永久に再宣戦する (winning→white_peace
    //   ループ)。適用可否を applyLandContractTransferGoal と同一ロジック (planLandContractTransfer) で
    //   開戦前に検証し、構造上勝ち取れない戦争を宣戦させない。
    return canTransferLandContract(ws, goal.holdingId, goal.fromPolityId, goal.toPolityId)
  }
  if (goal.kind === 'popular_revolt_independence') {
    if (goal.holdingIds.length === 0) return false
    if (goal.holdingIds.some((hid) => !ws.holdings[hid])) return false
    const cw = ws.polities[goal.commonwealthPolityId]
    const orig = ws.polities[goal.originalHolderPolityId]
    return !!cw && cw.active && !!orig && orig.active
  }
  if (goal.kind === 'resolve_seizure') {
    // 係争中で、勝てば実際に土地を移せる場合だけ開戦する。
    if (ws.seizureProcesses[goal.seizureProcessId]?.status !== 'contested') return false
    if (!ws.polities[goal.defenderPolityId]?.active) return false
    return planSeizureTransfer(ws, goal) !== undefined
  }
  if (goal.kind === 'subjugate_polity') {
    if (goal.attackerPolityId === goal.targetPolityId) return false
    const atk = ws.polities[goal.attackerPolityId]
    const tgt = ws.polities[goal.targetPolityId]
    if (!atk || !atk.active || !tgt || !tgt.active) return false
    // 奪取 = ownerHouse 差し替えのため両者に統治家が必須 (commonwealth 除外, design §2)
    if (atk.ownerHouseId === undefined || tgt.ownerHouseId === undefined) return false
    if (politiesShareOwnerHouse(ws, goal.attackerPolityId, goal.targetPolityId)) return false
    return true
  }
  // change_contract_tax_rate
  if (!ws.holdings[goal.holdingId]) return false
  const contract = ws.landContracts[goal.landContractId]
  if (!contract || contract.holdingId !== goal.holdingId) return false
  return goal.newTaxRateToGrantor >= 0 && goal.newTaxRateToGrantor <= 1
}

export function runWarCreationSystem(ctx: TickContext): TickContext {
  if (!ctx.config.conflictResolutionEnabled) return ctx
  const config = ctx.config
  const absoluteWeek = ctx.state.absoluteWeek
  const log = createLogger(config.debug)

  const candidates: DiplomaticPlay[] = []
  for (const id of Object.keys(ctx.state.diplomaticPlays).sort()) {
    const play = ctx.state.diplomaticPlays[id as DiplomaticPlayId]
    if (!play) continue
    if (play.status !== 'escalated') continue
    if (
      play.kind !== 'land_claim' &&
      play.kind !== 'contract_tax_revision' &&
      play.kind !== 'revolt_negotiation' &&
      play.kind !== 'subjugation' &&
      play.kind !== 'seizure_ultimatum'
    )
      continue
    candidates.push(play)
  }
  if (candidates.length === 0) return ctx

  const ws: WorldState = {
    ...ctx.state,
    // v0.66: recordHostileActMut が当事者統治家成員の attitudes を書き込む
    persons: { ...ctx.state.persons },
    wars: { ...ctx.state.wars },
    warIndex: {
      byParticipant: { ...ctx.state.warIndex.byParticipant },
      byOriginDiplomaticPlay: { ...ctx.state.warIndex.byOriginDiplomaticPlay },
    },
    diplomaticPlays: { ...ctx.state.diplomaticPlays },
  }

  const declared: {
    war: War
    issueKind: DiplomaticPlay['kind']
    joinedSupporters: { sideKey: WarSideKey; polityId: PolityId }[]
    hostilityTransitions: RelationTransition[]
  }[] = []
  const averted: {
    attacker: OrganizationRef
    defender: OrganizationRef
    winChance: number
    threshold: number
  }[] = []
  let created = 0

  for (const play of candidates) {
    // §6.2.2 polity 限定 (land/tax は生成時点で polity 同士だが防御的に確認)。
    if (play.initiator.kind !== 'polity' || play.target.kind !== 'polity') {
      setPlayStatusMut(ws, play.id, 'cancelled', 'voided')
      continue
    }
    // v0.45.2 同家戦争防止ゲート (安全網): play 開始後に ownership が変わって同家になった
    //   ペアは war 化しない。revolt_negotiation は commonwealth 側 ownerHouseId undefined
    //   なので自然に素通りする。
    if (politiesShareOwnerHouse(ws, play.initiator.id, play.target.id)) {
      setPlayStatusMut(ws, play.id, 'cancelled', 'voided')
      continue
    }
    // §6.2.4 dedup。
    if (hasActiveWarForIssue(ws, play)) {
      setPlayStatusMut(ws, play.id, 'cancelled', 'voided')
      continue
    }
    const requiredWarScore =
      play.kind === 'land_claim'
        ? config.defaultTransferLandWarScore
        : play.kind === 'subjugation'
          ? config.defaultSubjugationWarScore
          : play.kind === 'seizure_ultimatum'
            ? config.defaultSeizureWarScore
            : play.kind === 'revolt_negotiation'
              ? config.defaultPopularRevoltWarScore
              : config.defaultChangeContractTaxWarScore
    const goal = createWarGoalFromDiplomaticPlay(ws, play, requiredWarScore)
    if (
      !goal ||
      !isWarGoalApplicable(ws, goal) ||
      // v0.69: 交渉中に契約の持ち主が替わった税率改定は、無関係な国どうしの戦争になる。
      !areTaxGoalPartiesCurrent(ws, goal, play.initiator.id, play.target.id)
    ) {
      setPlayStatusMut(ws, play.id, 'cancelled', 'voided')
      continue
    }
    // v0.42 §6 開戦ゲート: 勝率 × 指導者性格で「勝てない戦争」を見送る。
    //   revolt_negotiation は除外 (叛乱は計算的開戦ではなく、cancel すると revoltState.warId が宙に浮く)。
    //   推定戦力は動員可能連隊で算出 (warEstimateSelectors)。winChance < threshold なら撤退し、
    //   既存の cancelled 経路で escalated を終結させる (createWar はスキップ)。
    if (config.winChanceWarGateEnabled && play.kind !== 'revolt_negotiation') {
      const winChance = estimateAttackerWinChance(ws, config, play.initiator, play.target)
      const threshold = calcGeneralDeclareThreshold(ws, play.initiator.id, config)
      if (winChance < threshold) {
        setPlayStatusMut(ws, play.id, 'cancelled', 'voided')
        averted.push({
          attacker: play.initiator,
          defender: play.target,
          winChance,
          threshold,
        })
        continue
      }
    }
    // §6.2: 上限超過分は escalated のまま次 tick に回す (cancel しない)。
    if (created >= config.maxConflictsResolvedPerTick) break

    // v0.43 §10.3a: supporter copy filter。play は 1 件ずつ処理し、createWar (= byParticipant
    //   登録) 完了後に次の play を評価するため、同一 supporter の 2 war 同時参戦レースは起きない。
    const acceptedKeys = new Set<string>([
      organizationKey(play.initiator),
      organizationKey(play.target),
    ])
    const attackerSupporters = collectWarSupporters(
      ws,
      play.initiatorSupporters,
      acceptedKeys,
      play.target.id,
    )
    const defenderSupporters = collectWarSupporters(
      ws,
      play.targetSupporters,
      acceptedKeys,
      play.initiator.id,
    )

    const war = createWar(ws, {
      attacker: play.initiator,
      defender: play.target,
      warGoals: [goal],
      targetWarScore: goal.requiredWarScore,
      startedWeek: absoluteWeek,
      originDiplomaticPlayId: play.id,
      ...(play.aimId !== undefined ? { aimId: play.aimId } : {}),
      ...(attackerSupporters.length > 0 ? { attackerSupporters } : {}),
      ...(defenderSupporters.length > 0 ? { defenderSupporters } : {}),
    })
    log.log('WAR_PARTICIPANTS', {
      warId: war.id,
      attackers: war.attacker.participants.map((p) => organizationKey(p.actor)).join(','),
      defenders: war.defender.participants.map((p) => organizationKey(p.actor)).join(','),
      droppedSupporters:
        play.initiatorSupporters.length +
        play.targetSupporters.length -
        attackerSupporters.length -
        defenderSupporters.length,
    })
    // v0.39: revolt_negotiation の場合、revoltState.warId を補完
    if (play.kind === 'revolt_negotiation' && play.initiator.kind === 'polity') {
      const cw = ws.polities[play.initiator.id]
      if (cw?.revoltState?.kind === 'revolting') {
        ws.polities[play.initiator.id] = {
          ...cw,
          revoltState: { ...cw.revoltState, warId: war.id },
        }
      }
    }
    // §6.8: War 化成功 → 元 play は resolved_by_conflict (WAR_DECLARED のみ emit)。
    setPlayStatusMut(ws, play.id, 'resolved_by_conflict', 'escalated_to_war')
    // v0.66: 開戦を被侵略側の記憶に刻む (revolt は国内なので対象外)
    const hostilityTransitions =
      play.kind !== 'revolt_negotiation'
        ? recordHostileActMut(ws, config, {
            kind: 'war_declared',
            aggressorPolityId: play.initiator.id,
            victimPolityId: play.target.id,
          })
        : []
    declared.push({
      war,
      issueKind: play.kind,
      joinedSupporters: [
        // collectWarSupporters は polity actor のみ通すため id は PolityId。
        ...attackerSupporters.map((s) => ({
          sideKey: 'attacker' as const,
          polityId: s.actor.id as PolityId,
        })),
        ...defenderSupporters.map((s) => ({
          sideKey: 'defender' as const,
          polityId: s.actor.id as PolityId,
        })),
      ],
      hostilityTransitions,
    })
    created++
  }

  let next: TickContext = { ...ctx, state: ws }
  for (const d of declared) {
    next = emitWarDeclared(next, d.war, d.issueKind)
    // v0.43 §10.4: copy filter 通過 supporter ごとに WAR_PARTICIPANT_JOINED。
    for (const j of d.joinedSupporters) {
      next = emitWarParticipantJoined(next, d.war, j.sideKey, j.polityId)
    }
    next = emitRelationTransitions(next, d.hostilityTransitions)
  }
  for (const a of averted) {
    next = emitWarAverted(next, a.attacker, a.defender, a.winChance, a.threshold)
  }
  return next
}
