import type { TickContext, CreateSimEventInput } from './context'
import type { WorldState } from '../types/world'
import type { SimulationConfig } from '../config/defaultConfig'
import type { SimEvent } from '../types/event'
import type { EventId } from '../types/ids'
import type { SeizureProcess } from '../types/seizureProcess'
import { updateSeizureProgressMut } from '../mutations/seizureMutations'
import { createSeizureUltimatumPlayMut } from '../mutations/diplomaticPlayCreation'
import { planSeizureTransfer } from '../selectors/seizureSelectors'
import { createPressureMut } from '../mutations/pressureMutations'
import { calcPolityMilitaryPower } from '../selectors/militarySelectors'
import { getPolityLeaderOrOwnerHouseLeader } from '../selectors/officeSelectors'
import { getAttitudeTowardPolity } from '../selectors/relationSelectors'
import { createLogger } from '../debug/logger'
import { buildSeizureContestedInput } from './seizureClaimEvents'
import { draftForSeizureResolution, resolveSeizureMut } from './seizureResolution'

// v0.65 押領 (SeizureProcess): 毎週実行。active な SeizureProcess の週次進捗を積み上げ、
// 成立 (effectiveProgress >= 100) / 失敗 (deadline 到達) / エスカレーション (防御側が抗戦を決断)
// を判定する。'contested' 化した SeizureProcess は本 system の対象外で、押領側の最後通牒
// (diplomaticPlaySeizure) と戦争 (peaceSettlementSystem) が決着させる。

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
  // polity:leader office は通常存在する (実測: 30 年時点で全 active Polity が保有) が、
  // 不在 (worldgen 直後・遷移中・test fixture 等) の場合は owner house の当主に
  // fallback する (getPolityLeaderOrOwnerHouseLeader、officeSelectors.ts 参照)。
  const leaderId = getPolityLeaderOrOwnerHouseLeader(state, process.defenderPolityId)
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
    ...draftForSeizureResolution(ctx.state),
    // エスカレーション時に最後通牒 (外交劇) を作る。
    diplomaticPlays: { ...ctx.state.diplomaticPlays },
    diplomaticOffers: { ...ctx.state.diplomaticOffers },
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
    // 係争化した押領は最後通牒か戦争で決着する (期限も適用しない)。
    if (process.status !== 'active') continue

    // 期限切れ、または土地の持ち主や格が変わって、もう奪えない場合は失敗。
    const expired = absoluteWeek >= process.deadlineWeek
    if (expired || !planSeizureTransfer(ws, process)) {
      resolveSeizureMut(ws, config, process.id, 'failed', emitEvent)
      changed = true
      log.log('SEIZURE', {
        seizureProcessId: process.id,
        holdingId: process.holdingId,
        action: expired ? 'failed_deadline' : 'failed_untransferable',
      })
      continue
    }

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
      escalateSeizureProcessMut(ws, config, updated, emitEvent)
      log.log('SEIZURE', {
        seizureProcessId: updated.id,
        holdingId: updated.holdingId,
        effectiveProgress,
        action: 'escalated',
      })
      continue
    }

    if (effectiveProgress >= 100) {
      const succeeded = resolveSeizureMut(ws, config, updated.id, 'succeeded', emitEvent)
      log.log('SEIZURE', {
        seizureProcessId: updated.id,
        holdingId: updated.holdingId,
        effectiveProgress,
        action: !succeeded ? 'failed' : capitulation ? 'succeeded_capitulation' : 'succeeded',
      })
    }
  }

  if (!changed) return ctx

  return { ...ctx, state: ws, events: [...ctx.events, ...newEvents], nextEventIndex }
}

// 防御側が抗戦を決めた場合の処理: 進捗を止めて 'contested' にし、押領側の最後通牒を起こす。
// 最後通牒を起こせない場合 (当事国の同家化など) は、その場で押領を失敗させる。
function escalateSeizureProcessMut(
  ws: WorldState,
  config: SimulationConfig,
  process: SeizureProcess,
  emitEvent: (input: CreateSimEventInput) => void,
): void {
  createPressureMut(ws, {
    kind: 'seizure_threat',
    source: { kind: 'polity', id: process.aggressorPolityId },
    target: { kind: 'polity', id: process.defenderPolityId },
    relatedObligation: { kind: 'seizure_process', id: process.id },
    priority: 1,
    createdWeek: ws.absoluteWeek,
    status: 'active',
    reasonIds: [],
  })
  ws.seizureProcesses[process.id] = { ...process, status: 'contested' }
  emitEvent(buildSeizureContestedInput(ws, process))

  const contestingPlayId = createSeizureUltimatumPlayMut(ws, config, process, emitEvent)
  if (!contestingPlayId) {
    resolveSeizureMut(ws, config, process.id, 'failed', emitEvent)
    return
  }
  ws.seizureProcesses[process.id] = { ...process, status: 'contested', contestingPlayId }
}
