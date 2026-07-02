import type { TickContext, CreateSimEventInput } from './context'
import type { WorldState } from '../types/world'
import type { SimulationConfig } from '../config/defaultConfig'
import type { SimEvent } from '../types/event'
import type { EventId } from '../types/ids'
import type { SeizureProcess } from '../types/seizureProcess'
import {
  updateSeizureProgressMut,
  resolveSeizureSuccessMut,
  resolveSeizureFailureMut,
} from '../mutations/seizureMutations'
import { createPressureMut } from '../mutations/pressureMutations'
import { calcPolityMilitaryPower } from '../selectors/militarySelectors'
import { getPolityLeader, getHouseLeader } from '../selectors/officeSelectors'
import { getAttitudeTowardPolity } from '../selectors/relationSelectors'
import { createLogger } from '../debug/logger'
import {
  buildSeizureSucceededInput,
  buildSeizureFailedInput,
  buildSeizureContestedInput,
  buildClaimCreatedInput,
} from './seizureClaimEvents'
import { recordHostileActMut } from '../mutations/hostilityMutations'
import { buildRelationTransitionInput } from './relationEvents'

// v0.65 押領 (SeizureProcess): 毎週実行。active な SeizureProcess の週次進捗を積み上げ、
// 成立 (effectiveProgress >= 100) / 失敗 (deadline 到達) / エスカレーション (防御側が外交劇/戦争へ
// 持ち込む) を判定する。'contested' 化した SeizureProcess は本 system の対象外
// (以後は外交劇/戦争の決着待ち。後続タスクが resolve_seizure WarGoal 経由で決着させる)。

export type SeizureTaskOutlook = 'winning' | 'losing'

export type DefenderEscalationEvaluation = {
  taskOutlook: SeizureTaskOutlook
  warWinnable: boolean
  capitulation: boolean
}

// 防御側の2軸判定 (§2.4):
//   taskOutlook  : 自身の defenderProgressRate が aggressorProgressRate の 80% 未満なら Task 対決で負ける
//   warWinnable  : 軍事力で defender > aggressor * 0.8 なら戦争に持ち込んでも勝算がある
//   capitulation : aggressor > defender * seizureCapitulationPowerRatio なら圧倒的劣勢で屈服するしかない
// 呼び出し側 (runSeizureProcessSystem) がこの3値から最終アクション (継続/早期エスカレーション/
// 自動エスカレーション/屈服) を導出する。
export function evaluateDefenderEscalation(
  state: WorldState,
  config: SimulationConfig,
  process: SeizureProcess,
): DefenderEscalationEvaluation {
  const aggressorPower = calcPolityMilitaryPower(state, config, process.aggressorPolityId)
  const defenderPower = calcPolityMilitaryPower(state, config, process.defenderPolityId)
  const taskOutlook: SeizureTaskOutlook =
    process.defenderProgressRate < process.aggressorProgressRate * 0.8 ? 'losing' : 'winning'

  // v0.66 §3.4: 防御側指導者の加害側への attitude で 2 軸判定を補正する。
  //   深い恨み → 勝算が薄くても抗戦する / 強い畏怖 → 早く屈服する。
  // polity:leader office が無い (現状の統治構造では常態) 場合は owner house の当主に
  // fallback する (getPolityRelationLabel と同じパターン、relationSelectors.ts 参照)。
  let leaderId = getPolityLeader(state, process.defenderPolityId)
  if (!leaderId) {
    const defenderPolity = state.polities[process.defenderPolityId]
    if (defenderPolity?.ownerHouseId) {
      leaderId = getHouseLeader(state, defenderPolity.ownerHouseId)
    }
  }
  const leader = leaderId ? state.persons[leaderId] : undefined
  const attitude =
    leader && leader.alive
      ? getAttitudeTowardPolity(state, leader, process.aggressorPolityId)
      : { affection: 0, respect: 0 }
  const grudge = attitude.affection <= config.escalationGrudgeAffectionThreshold
  const fear = attitude.respect >= config.escalationFearRespectThreshold

  const warWinnableFactor = grudge
    ? config.escalationGrudgeWarOddsFactor
    : config.escalationWarWinnableFactor
  const capitulationRatio =
    config.seizureCapitulationPowerRatio * (fear ? config.escalationFearCapitulationFactor : 1)

  const warWinnable = defenderPower > aggressorPower * warWinnableFactor
  const capitulation = aggressorPower > defenderPower * capitulationRatio
  return { taskOutlook, warWinnable, capitulation }
}

export function runSeizureProcessSystem(ctx: TickContext): TickContext {
  const config = ctx.config
  const absoluteWeek = ctx.state.absoluteWeek
  const log = createLogger(config.debug)

  const ws: WorldState = {
    ...ctx.state,
    // v0.66: recordHostileActMut が当事者統治家成員の attitudes を書き込む
    persons: { ...ctx.state.persons },
    seizureProcesses: { ...ctx.state.seizureProcesses },
    seizureProcessIndex: {
      byHolding: { ...ctx.state.seizureProcessIndex.byHolding },
      byAggressor: { ...ctx.state.seizureProcessIndex.byAggressor },
      byDefender: { ...ctx.state.seizureProcessIndex.byDefender },
    },
    // resolveSeizureSuccessMut が land transfer + grace period 設定で書き込む。
    holdings: { ...ctx.state.holdings },
    // resolveSeizureSuccessMut -> createClaimFromLostTerritoryMut が書き込む。
    claims: { ...ctx.state.claims },
    claimIndex: {
      byClaimant: { ...ctx.state.claimIndex.byClaimant },
      byHolding: { ...ctx.state.claimIndex.byHolding },
    },
    // resolveSeizureSuccessMut/resolveSeizureFailureMut -> cancelEnforceProjectMut が書き込む。
    projects: { ...ctx.state.projects },
    projectIndex: {
      byOwner: { ...ctx.state.projectIndex.byOwner },
      byAim: { ...ctx.state.projectIndex.byAim },
      byParentProject: { ...ctx.state.projectIndex.byParentProject },
      byCreatorPerson: { ...ctx.state.projectIndex.byCreatorPerson },
      bySupervisorPerson: { ...ctx.state.projectIndex.bySupervisorPerson },
      byRelatedEntity: { ...ctx.state.projectIndex.byRelatedEntity },
    },
    // エスカレーション時に seizure_threat Pressure を発行する。
    pressures: { ...ctx.state.pressures },
    pressureIndex: {
      byTarget: { ...ctx.state.pressureIndex.byTarget },
      bySource: { ...ctx.state.pressureIndex.bySource },
      byDiplomaticPlay: { ...ctx.state.pressureIndex.byDiplomaticPlay },
      byProject: { ...ctx.state.pressureIndex.byProject },
    },
  }

  const newEvents: SimEvent[] = []
  let nextEventIndex = ctx.nextEventIndex
  function emitEvent(input: CreateSimEventInput): void {
    const id = `e-${ws.absoluteWeek}-${nextEventIndex}` as EventId
    nextEventIndex++
    newEvents.push({
      id,
      year: ws.currentYear,
      weekOfYear: ws.currentWeekOfYear,
      type: input.type,
      importance: input.importance,
      messageKey: input.messageKey,
      messageParams: input.messageParams,
      entityRefs: input.entityRefs ?? [],
      reasons: input.reasons ?? [],
      effects: input.effects ?? [],
    })
  }

  let changed = false

  for (const process of Object.values(ws.seizureProcesses)) {
    if (!process) continue
    // terminal (succeeded/failed/cancelled) はスキップ
    if (process.status !== 'active' && process.status !== 'contested') continue

    // deadline 到達: active/contested 問わず時間切れで失敗。
    // contested でも外交劇/戦争が決着しないまま期限を迎えたら押領は不発。
    if (absoluteWeek >= process.deadlineWeek) {
      resolveSeizureFailureMut(ws, process.id)
      changed = true
      emitEvent(buildSeizureFailedInput(ws, process))
      const transitions = recordHostileActMut(ws, config, {
        kind: 'seizure_repelled',
        aggressorPolityId: process.aggressorPolityId,
        victimPolityId: process.defenderPolityId,
      })
      for (const tr of transitions) emitEvent(buildRelationTransitionInput(ws, tr))
      log.log('SEIZURE', {
        seizureProcessId: process.id,
        holdingId: process.holdingId,
        action: 'failed_deadline',
      })
      continue
    }

    // contested なら進捗更新とエスカレーション判定をスキップ（外交劇/戦争で決着待ち）
    if (process.status === 'contested') continue

    // 週次進捗: 生成時に決定された rate を両側に積み上げる (Task 完了ボーナスとは別の加算チャネル)。
    updateSeizureProgressMut(ws, process.id, 'aggressor', process.aggressorProgressRate)
    updateSeizureProgressMut(ws, process.id, 'defender', process.defenderProgressRate)
    changed = true

    const updated = ws.seizureProcesses[process.id]
    if (!updated) continue
    const effectiveProgress = updated.aggressorProgress - updated.defenderProgress

    const { taskOutlook, warWinnable, capitulation } = evaluateDefenderEscalation(
      ws,
      config,
      updated,
    )
    // Losing + (warWinnable or 閾値到達) -> エスカレーション。ただし圧倒的劣勢 (capitulation) なら
    // 逆らわず屈服する (エスカレーションしない)。Winning なら Task 対決を続ける。
    const shouldEscalate =
      taskOutlook === 'losing' &&
      !capitulation &&
      (warWinnable || effectiveProgress >= config.seizureAutoEscalationThreshold)

    if (shouldEscalate) {
      escalateSeizureProcessMut(ws, updated, absoluteWeek)
      emitEvent(buildSeizureContestedInput(ws, updated))
      log.log('SEIZURE', {
        seizureProcessId: updated.id,
        holdingId: updated.holdingId,
        effectiveProgress,
        action: 'escalated',
      })
      continue
    }

    if (effectiveProgress >= 100) {
      const claimId = resolveSeizureSuccessMut(ws, config, updated.id, absoluteWeek)
      emitEvent(buildSeizureSucceededInput(ws, updated))
      const claim = claimId ? ws.claims[claimId] : undefined
      if (claim) emitEvent(buildClaimCreatedInput(ws, claim))
      const transitions = recordHostileActMut(ws, config, {
        kind: 'seizure_succeeded',
        aggressorPolityId: updated.aggressorPolityId,
        victimPolityId: updated.defenderPolityId,
      })
      for (const tr of transitions) emitEvent(buildRelationTransitionInput(ws, tr))
      log.log('SEIZURE', {
        seizureProcessId: updated.id,
        holdingId: updated.holdingId,
        effectiveProgress,
        action: capitulation ? 'succeeded_capitulation' : 'succeeded',
      })
    }
  }

  if (!changed) return ctx

  return { ...ctx, state: ws, events: [...ctx.events, ...newEvents], nextEventIndex }
}

// 防御側がエスカレーションを決断した場合の処理: defender へ seizure_threat Pressure を発行し、
// SeizureProcess を 'contested' に凍結して以後の週次進捗を止める。Pressure -> Aim(resist_seizure)
// -> DiplomaticPlay/War の接続 (§2.4 step 3) は後続タスクの責務 (既存の pressure/aim 生成
// パイプラインに接続する)。
function escalateSeizureProcessMut(
  ws: WorldState,
  process: SeizureProcess,
  absoluteWeek: number,
): void {
  createPressureMut(ws, {
    kind: 'seizure_threat',
    source: { kind: 'polity', id: process.aggressorPolityId },
    target: { kind: 'polity', id: process.defenderPolityId },
    relatedObligation: { kind: 'seizure_process', id: process.id },
    priority: 1,
    createdWeek: absoluteWeek,
    status: 'active',
    reasonIds: [],
  })
  ws.seizureProcesses[process.id] = { ...process, status: 'contested' }
}
