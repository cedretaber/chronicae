import type { TickContext } from './context'
import { clamp } from '../utils/math'
import type { DiplomaticPlay, DiplomaticOffer } from '../types/diplomaticPlay'
import { validateOffer, evaluateOffer, getOfferEvaluator } from './diplomaticOfferEvaluation'
import { isDeadlineReached } from './diplomaticPlayHelpers'

export type UltimatumStep = {
  ctx: TickContext
  // 今回受諾された offer (受諾の適用は呼び出し側の責務)
  acceptedOffer?: DiplomaticOffer
  // 緊張が閾値に達したか期限を迎え、開戦か撤退かを決める段階に来た
  climax: boolean
}

// 最後通牒型の外交劇 (subjugation / seizure_ultimatum) に共通する 1 tick 分の進行:
// 緊張の構造的上昇と、未評価の offer の評価。
export function advanceUltimatum(ctx: TickContext, play: DiplomaticPlay): UltimatumStep {
  const config = ctx.config
  const state = ctx.state

  const factor = config.diplomaticPlayStructuralProgressFactor
  let nextTension = clamp(play.tension + config.diplomaticPlayBaseTensionGain * factor, 0, 100)
  let nextProgress = play.progress

  const playUpdate: Partial<DiplomaticPlay> = {}
  const offersUpdate: Record<string, DiplomaticOffer> = {}
  let acceptedOffer: DiplomaticOffer | undefined

  const currentOfferId = play.currentOfferId
  const offer =
    currentOfferId && currentOfferId !== play.lastEvaluatedOfferId
      ? state.diplomaticOffers[currentOfferId]
      : undefined
  if (offer) {
    playUpdate.lastEvaluatedOfferId = offer.id
    if (!validateOffer(state, config, play, offer).valid) {
      offersUpdate[offer.id as string] = { ...offer, status: 'rejected' }
      playUpdate.lastRejectedOfferId = offer.id
      nextTension = clamp(nextTension + config.invalidOfferTensionDelta, 0, 100)
    } else {
      const evaluation = evaluateOffer(state, config, play, offer, getOfferEvaluator(play, offer))
      nextProgress = clamp(nextProgress + config.validOfferProgressDelta, 0, 100)
      if (evaluation.accepted) {
        offersUpdate[offer.id as string] = { ...offer, status: 'accepted' }
        acceptedOffer = offer
      } else {
        offersUpdate[offer.id as string] = { ...offer, status: 'rejected' }
        playUpdate.lastRejectedOfferId = offer.id
        nextProgress = clamp(nextProgress + evaluation.progressDelta, 0, 100)
        nextTension = clamp(nextTension + evaluation.tensionDelta, 0, 100)
      }
    }
  }

  const nextCtx: TickContext = {
    ...ctx,
    state: {
      ...state,
      diplomaticPlays: {
        ...state.diplomaticPlays,
        [play.id]: { ...play, ...playUpdate, progress: nextProgress, tension: nextTension },
      },
      diplomaticOffers: { ...state.diplomaticOffers, ...offersUpdate },
    },
  }
  return {
    ctx: nextCtx,
    ...(acceptedOffer ? { acceptedOffer } : {}),
    climax:
      nextTension >= config.diplomaticPlayEscalationThreshold ||
      isDeadlineReached(nextCtx.state, play),
  }
}
