import type { TickContext } from './context'
import type { SeizureProcessId } from '../types/ids'
import { isSeizureContestOngoing } from '../selectors/seizureSelectors'
import { createLogger } from '../debug/logger'
import { resolveSeizureCtx } from './seizureResolution'

// v0.68: 決着をつける外交劇も戦争も残っていない係争中の押領を、失敗として終わらせる。
//   断念・外交劇の無効化・開戦の見送り・当事国の消滅・孤児化した戦争をここで一括して扱う。
//   外交劇と戦争の後片付けの後に毎週実行し、年末の整合性検査に未決着の係争を持ち越さない。
export function runSeizureContestReconcileSystem(ctx: TickContext): TickContext {
  const log = createLogger(ctx.config.debug)
  let next = ctx
  for (const idStr of Object.keys(ctx.state.seizureProcesses).sort()) {
    const process = next.state.seizureProcesses[idStr as SeizureProcessId]
    if (process?.status !== 'contested') continue
    if (isSeizureContestOngoing(next.state, process)) continue
    next = resolveSeizureCtx(next, process.id, 'failed').ctx
    log.log('SEIZURE', {
      seizureProcessId: process.id,
      holdingId: process.holdingId,
      action: 'failed_contest_over',
    })
  }
  return next
}
