import type { TickContext } from './context'
import { createSimEvent } from './context'
import type { Aim } from '../types/goal'
import { TERMINAL_DIPLOMATIC_PLAY_STATUSES } from '../types/diplomaticPlay'
import { nameParam, entityRef } from '../types/event'
import { getOwnerNameKey, getOwnerNameRefForEmit } from '../utils/ownerNames'
import { clamp } from '../utils/math'

const TERMINAL_PLAY_SET = new Set<string>(TERMINAL_DIPLOMATIC_PLAY_STATUSES as readonly string[])

type AimResult = 'succeeded' | 'failed' | 'none'

// v0.69: 開戦に至った play では aim を進めない (参照を外すだけ)。以前は宣戦した時点で成果に数え、
//   負けても目標が達成されていた。成否は終戦時に戦争の勝敗で決める。
export function runAimOutcomeSystem(ctx: TickContext): TickContext {
  let currentCtx = ctx

  for (const play of Object.values(currentCtx.state.diplomaticPlays)) {
    if (!TERMINAL_PLAY_SET.has(play.status)) continue
    if (!play.aimId) continue

    const aim = currentCtx.state.aims[play.aimId]
    if (!aim || aim.status !== 'active') continue

    let result: AimResult = 'failed'
    if (play.status === 'settled') result = 'succeeded'
    else if (play.status === 'resolved_by_conflict') result = 'none'

    const released: Aim = { ...aim }
    delete released.activeDiplomaticPlayId
    currentCtx = applyAimResult(currentCtx, released, result)
  }

  // peaceSettlementSystem と同じ週の直後に走るので、今週終わった戦争だけを見れば 1 度ずつ数えられる。
  //   白紙和平と中止は、成果にも失敗にも数えない。
  for (const war of Object.values(currentCtx.state.wars)) {
    if (war.aimId === undefined || war.endedWeek !== currentCtx.state.absoluteWeek) continue
    if (war.status !== 'attacker_won' && war.status !== 'defender_won') continue
    const aim = currentCtx.state.aims[war.aimId]
    if (!aim || aim.status !== 'active') continue
    currentCtx = applyAimResult(
      currentCtx,
      aim,
      war.status === 'attacker_won' ? 'succeeded' : 'failed',
    )
  }

  return currentCtx
}

function applyAimResult(ctx: TickContext, aim: Aim, result: AimResult): TickContext {
  let currentCtx = ctx
  const progressDelta =
    result === 'succeeded' ? currentCtx.config.aimProgressGainLandOrContractProject : 0
  const cleanedAim: Aim = {
    ...aim,
    progress: clamp(aim.progress + progressDelta, 0, aim.targetProgress),
    successfulProjectCount: aim.successfulProjectCount + (result === 'succeeded' ? 1 : 0),
    failedProjectCount: aim.failedProjectCount + (result === 'failed' ? 1 : 0),
  }

  const tolerance = currentCtx.config.aimProgressCompletionTolerance
  const aimSucceeded = cleanedAim.progress >= cleanedAim.targetProgress - tolerance
  if (aimSucceeded) {
    cleanedAim.progress = cleanedAim.targetProgress
    cleanedAim.status = 'succeeded'
  }

  currentCtx = {
    ...currentCtx,
    state: {
      ...currentCtx.state,
      aims: { ...currentCtx.state.aims, [aim.id]: cleanedAim },
    },
  }

  if (aimSucceeded) {
    const ownerNameKey = getOwnerNameKey(currentCtx.state, aim.owner)
    const { event, ctx: evCtx } = createSimEvent(currentCtx, {
      type: 'AIM_SUCCEEDED',
      importance: 'minor',
      messageKey: 'aim.succeeded',
      messageParams: {
        owner: nameParam(
          getOwnerNameRefForEmit(currentCtx.state, aim.owner).category,
          ownerNameKey,
        ),
        kind: aim.kind,
      },
      entityRefs: [entityRef(aim.owner.kind, aim.owner.id, 'owner', ownerNameKey)],
    })
    currentCtx = { ...evCtx, events: [...evCtx.events, event] }
  }
  return currentCtx
}
