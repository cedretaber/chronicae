import type { TickContext } from './context'
import { clamp } from '../utils/math'
import type { DiplomaticPlay, DiplomaticOffer } from '../types/diplomaticPlay'
import { entityRef, nameParam } from '../types/event'
import { getPolityNameRefForEmit } from '../selectors/nameRefSelectors'
import { politiesShareOwnerHouse } from '../selectors/polityRelations'
import { validateOffer, evaluateOffer, getOfferEvaluator } from './diplomaticOfferEvaluation'
import { applySettledOffer } from '../mutations/diplomaticOfferMutations'
import { applyPolityCapture } from '../mutations/polityCaptureMutations'
import { emitPolityCaptured } from './warEvents'
import { isDeadlineReached, escalateOrStandDown, setPlayStatus } from './diplomaticPlayHelpers'
import { recordHostileActCtx } from './relationEvents'

// v0.67 征服戦争 (subjugation-war-design.md §3.2/§8): subjugation play の進行。
//   submit_polity demand 1 本の最後通牒型。受諾 = 城下の盟 (流血なしの奪取)。
//   拒否/期限切れ → tension escalation → warCreationSystem が subjugate_polity War に変換する。
export function progressSubjugation(ctx: TickContext, play: DiplomaticPlay): TickContext {
  const config = ctx.config
  const state = ctx.state
  if (play.initiator.kind !== 'polity' || play.target.kind !== 'polity') return ctx

  const initiatorPolityId = play.initiator.id
  const defenderPolityId = play.target.id

  if (!play.issue || play.issue.kind !== 'subjugation') {
    return setPlayStatus(ctx, play.id, 'cancelled', 'voided')
  }

  const initiator = state.polities[initiatorPolityId]
  const defender = state.polities[defenderPolityId]
  if (
    !initiator ||
    !initiator.active ||
    !defender ||
    !defender.active ||
    initiator.ownerHouseId === undefined ||
    defender.ownerHouseId === undefined
  ) {
    return setPlayStatus(ctx, play.id, 'cancelled', 'voided')
  }
  if (politiesShareOwnerHouse(state, initiatorPolityId, defenderPolityId)) {
    return setPlayStatus(ctx, play.id, 'cancelled', 'voided')
  }

  // Structural tension update (every tick)
  const factor = config.diplomaticPlayStructuralProgressFactor
  let nextTension = clamp(play.tension + config.diplomaticPlayBaseTensionGain * factor, 0, 100)
  let nextProgress = play.progress

  // Build play update object
  const playUpdate: Partial<DiplomaticPlay> = {}
  const offersUpdate: Record<string, DiplomaticOffer> = {}

  // Offer evaluation (only when new offer exists)
  const currentOfferId = play.currentOfferId
  const needsEvaluation = currentOfferId && currentOfferId !== play.lastEvaluatedOfferId
  let offerAccepted = false
  let acceptedOffer: DiplomaticOffer | undefined

  if (needsEvaluation) {
    const offer = state.diplomaticOffers[currentOfferId]
    if (offer) {
      const validation = validateOffer(state, config, play, offer)
      if (!validation.valid) {
        offersUpdate[currentOfferId as string] = { ...offer, status: 'rejected' }
        playUpdate.lastRejectedOfferId = currentOfferId
        playUpdate.lastEvaluatedOfferId = currentOfferId
        nextTension = clamp(nextTension + config.invalidOfferTensionDelta, 0, 100)
      } else {
        const evaluator = getOfferEvaluator(play, offer)
        const evaluation = evaluateOffer(state, config, play, offer, evaluator)
        playUpdate.lastEvaluatedOfferId = currentOfferId
        nextProgress = clamp(nextProgress + config.validOfferProgressDelta, 0, 100)
        if (evaluation.accepted) {
          offersUpdate[currentOfferId as string] = { ...offer, status: 'accepted' }
          offerAccepted = true
          acceptedOffer = offer
        } else {
          offersUpdate[currentOfferId as string] = { ...offer, status: 'rejected' }
          playUpdate.lastRejectedOfferId = currentOfferId
          nextProgress = clamp(nextProgress + evaluation.progressDelta, 0, 100)
          nextTension = clamp(nextTension + evaluation.tensionDelta, 0, 100)
        }
      }
    }
  }

  // Apply state updates
  const nextCtx: TickContext = {
    ...ctx,
    state: {
      ...state,
      diplomaticPlays: {
        ...state.diplomaticPlays,
        [play.id]: { ...play, ...playUpdate, progress: nextProgress, tension: nextTension },
      },
      diplomaticOffers: {
        ...state.diplomaticOffers,
        ...offersUpdate,
      },
    },
  }

  // Handle accepted offer -> settlement (城下の盟)
  if (offerAccepted && acceptedOffer) {
    // 城下の盟: hostility 記録 → 奪取 → settled。demand_conceded は記録しない
    // (polity_captured のみ — design §8 の二重計上禁止)。
    const withHostility = recordHostileActCtx(nextCtx, {
      kind: 'polity_captured',
      aggressorPolityId: initiatorPolityId,
      victimPolityId: defenderPolityId,
    })
    const captured = applyPolityCapture(withHostility.state, {
      targetPolityId: defenderPolityId,
      winnerPolityId: initiatorPolityId,
    })
    if (!captured.ok) {
      // 受諾したが適用不能 (勝者家当主死亡等の稀ケース) → play を安全に閉じる
      return setPlayStatus(nextCtx, play.id, 'cancelled', 'voided')
    }
    let settledCtx: TickContext = { ...withHostility, state: captured.value.state }
    settledCtx = applySettledOffer(settledCtx, play, acceptedOffer) // submit_polity は no-op (併記 demand の将来互換)
    settledCtx = setPlayStatus(settledCtx, play.id, 'settled', 'demands_met')
    return emitPolityCaptured(settledCtx, {
      targetPolityId: defenderPolityId,
      winnerPolityId: initiatorPolityId,
      oldOwnerHouseId: captured.value.oldOwnerHouseId,
      mode: 'submission',
    })
  }

  // Escalation check
  if (nextTension >= config.diplomaticPlayEscalationThreshold) {
    const initiatorRef = getPolityNameRefForEmit(nextCtx.state, initiatorPolityId)
    const defenderRef = getPolityNameRefForEmit(nextCtx.state, defenderPolityId)
    const initiatorName = initiatorRef.nameKey
    const defenderName = defenderRef.nameKey
    return escalateOrStandDown(
      nextCtx,
      play,
      {
        polityIds: [initiatorPolityId, defenderPolityId],
        provinceIds: [],
        holdingIds: [],
        summary: `${initiatorName} demands the submission of ${defenderName}.`,
        messageKey: 'diplomatic_play.escalated_subjugation',
        messageParams: {
          initiator: nameParam(initiatorRef.category, initiatorName),
          defender: nameParam(defenderRef.category, defenderName),
        },
        eventEntityRefs: [
          entityRef('polity', initiatorPolityId, 'initiator', initiatorName),
          entityRef('polity', defenderPolityId, 'defender', defenderName),
        ],
      },
      // v0.67 Task 8: subjugation play は province を持たないため、province 前提の汎用
      //   'diplomatic_play.stood_down' ではなく専用 key を使う (§8 i18n 整合)。
      'diplomatic_play.stood_down_subjugation',
    )
  }

  // Deadline check -- 勝率を見て escalate or stand down (no 'failed')
  if (isDeadlineReached(nextCtx.state, play)) {
    const initiatorRef = getPolityNameRefForEmit(nextCtx.state, initiatorPolityId)
    const defenderRef = getPolityNameRefForEmit(nextCtx.state, defenderPolityId)
    const initiatorName = initiatorRef.nameKey
    const defenderName = defenderRef.nameKey
    return escalateOrStandDown(
      nextCtx,
      play,
      {
        polityIds: [initiatorPolityId, defenderPolityId],
        provinceIds: [],
        holdingIds: [],
        summary: `Deadlocked ultimatum erupts: ${initiatorName} moves against ${defenderName}.`,
        messageKey: 'diplomatic_play.escalated_subjugation',
        messageParams: {
          initiator: nameParam(initiatorRef.category, initiatorName),
          defender: nameParam(defenderRef.category, defenderName),
        },
        eventEntityRefs: [
          entityRef('polity', initiatorPolityId, 'initiator', initiatorName),
          entityRef('polity', defenderPolityId, 'defender', defenderName),
        ],
      },
      'diplomatic_play.stood_down_subjugation',
    )
  }

  return nextCtx
}
