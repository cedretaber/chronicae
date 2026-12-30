import type { TickContext } from './context'
import type { DiplomaticPlay } from '../types/diplomaticPlay'
import { entityRef, nameParam } from '../types/event'
import { getPolityNameRefForEmit, getHoldingNameRefForEmit } from '../selectors/nameRefSelectors'
import { politiesShareOwnerHouse } from '../selectors/polityRelations'
import { planSeizureTransfer } from '../selectors/seizureSelectors'
import { applySettledOffer } from '../mutations/diplomaticOfferMutations'
import { escalateOrStandDown, setPlayStatus } from './diplomaticPlayHelpers'
import { advanceUltimatum } from './diplomaticPlayUltimatum'
import { resolveSeizureCtx } from './seizureResolution'

// v0.68: 係争化した押領の最後通牒。initiator = 押領側、target = 防御側。
//   屈服 → 押領成立。拒否 → 開戦 (resolve_seizure War) か、勝てないと見て断念。
//   断念・無効化した場合の押領の失敗処理は seizureContestReconcileSystem が一括で行う。
export function progressSeizureUltimatum(ctx: TickContext, play: DiplomaticPlay): TickContext {
  if (play.initiator.kind !== 'polity' || play.target.kind !== 'polity') return ctx
  if (play.issue?.kind !== 'seizure_ultimatum') {
    return setPlayStatus(ctx, play.id, 'cancelled', 'voided')
  }
  const aggressorPolityId = play.initiator.id
  const defenderPolityId = play.target.id
  const { holdingId, provinceId, seizureProcessId } = play.issue
  const { state } = ctx

  if (
    state.seizureProcesses[seizureProcessId]?.status !== 'contested' ||
    !state.polities[defenderPolityId]?.active ||
    politiesShareOwnerHouse(state, aggressorPolityId, defenderPolityId) ||
    !planSeizureTransfer(state, { holdingId, aggressorPolityId, defenderPolityId })
  ) {
    return setPlayStatus(ctx, play.id, 'cancelled', 'voided')
  }

  const { ctx: nextCtx, acceptedOffer, climax } = advanceUltimatum(ctx, play)

  if (acceptedOffer) {
    const resolved = resolveSeizureCtx(nextCtx, seizureProcessId, 'succeeded')
    if (!resolved.succeeded) return setPlayStatus(resolved.ctx, play.id, 'cancelled', 'voided')
    // yield_seizure 自体は no-op (土地の移転は上で済んでいる)
    const settled = applySettledOffer(resolved.ctx, play, acceptedOffer)
    return setPlayStatus(settled, play.id, 'settled', 'demands_met')
  }
  if (!climax) return nextCtx

  const aggressorRef = getPolityNameRefForEmit(nextCtx.state, aggressorPolityId)
  const defenderRef = getPolityNameRefForEmit(nextCtx.state, defenderPolityId)
  const holdingRef = getHoldingNameRefForEmit(nextCtx.state, holdingId)
  return escalateOrStandDown(
    nextCtx,
    play,
    {
      polityIds: [aggressorPolityId, defenderPolityId],
      provinceIds: [provinceId],
      holdingIds: [holdingId],
      summary: `${aggressorRef.nameKey} moves to take ${holdingRef.nameKey} by force.`,
      messageKey: 'diplomatic_play.escalated_seizure',
      messageParams: {
        initiator: nameParam(aggressorRef.category, aggressorRef.nameKey),
        defender: nameParam(defenderRef.category, defenderRef.nameKey),
        holding: nameParam(holdingRef.category, holdingRef.nameKey),
      },
      eventEntityRefs: [
        entityRef('polity', aggressorPolityId, 'initiator', aggressorRef.nameKey),
        entityRef('polity', defenderPolityId, 'defender', defenderRef.nameKey),
        entityRef('holding', holdingId, 'holding', holdingRef.nameKey),
        entityRef('province', provinceId, 'province', state.provinces[provinceId]?.nameKey),
      ],
    },
    'diplomatic_play.stood_down_seizure',
  )
}
