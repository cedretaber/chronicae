import type { TickContext } from './context'
import type { DiplomaticPlay } from '../types/diplomaticPlay'
import { entityRef, nameParam } from '../types/event'
import { getPolityNameRefForEmit } from '../selectors/nameRefSelectors'
import { politiesShareOwnerHouse } from '../selectors/polityRelations'
import { advanceUltimatum } from './diplomaticPlayUltimatum'
import { applySettledOffer } from '../mutations/diplomaticOfferMutations'
import { applyPolityCapture } from '../mutations/polityCaptureMutations'
import { emitPolityCaptured } from './warEvents'
import { escalateOrStandDown, setPlayStatus } from './diplomaticPlayHelpers'
import { recordHostileActCtx } from './relationEvents'

// v0.67 征服戦争 (subjugation-war-design.md §3.2/§8): subjugation play の進行。
//   submit_polity demand 1 本の最後通牒型。受諾 = 城下の盟 (流血なしの奪取)。
//   拒否/期限切れ → tension escalation → warCreationSystem が subjugate_polity War に変換する。
export function progressSubjugation(ctx: TickContext, play: DiplomaticPlay): TickContext {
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

  const { ctx: nextCtx, acceptedOffer, climax } = advanceUltimatum(ctx, play)

  // Handle accepted offer -> settlement (城下の盟)
  if (acceptedOffer) {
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

  // 緊張が閾値に達したか期限到達 -- 勝率を見て escalate or stand down (no 'failed')
  if (climax) {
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

  return nextCtx
}
