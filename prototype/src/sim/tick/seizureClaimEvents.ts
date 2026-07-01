import type { TickContext, CreateSimEventInput } from './context'
import { createSimEvent } from './context'
import type { WorldState } from '../types/world'
import type { SeizureProcess } from '../types/seizureProcess'
import type { Claim, ClaimOrigin } from '../types/claim'
import type { EventEntityRef, EventMessageParams } from '../types/event'
import { nameParam, entityRef } from '../types/event'
import { getPolityNameRefForEmit, getHoldingNameRefForEmit } from '../selectors/nameRefSelectors'

// v0.65 Task 11: 押領 (SeizureProcess) / 請求権 (Claim) 系 event の共有 builder。
//   複数 system (taskSystem/taskProjectCompletion, seizureProcessSystem, peaceSettlementSystem,
//   prescriptionSystem, claimDecaySystem) から呼ばれるため warEvents.ts と同じ構成: 純粋な
//   CreateSimEventInput builder (build*) + ctx-threading 版 (emit*, immutable ctx パターンの
//   呼び出し元専用)。mutable draft パターンの呼び出し元 (local emitEvent クロージャを持つ system) は
//   build* を直接使う。

function seizureEventParts(
  state: WorldState,
  process: SeizureProcess,
): { messageParams: EventMessageParams; entityRefs: EventEntityRef[] } {
  const aggressorRef = getPolityNameRefForEmit(state, process.aggressorPolityId)
  const defenderRef = getPolityNameRefForEmit(state, process.defenderPolityId)
  const holdingRef = getHoldingNameRefForEmit(state, process.holdingId)
  const holding = state.holdings[process.holdingId]
  const messageParams: EventMessageParams = {
    aggressor: nameParam(aggressorRef.category, aggressorRef.nameKey),
    defender: nameParam(defenderRef.category, defenderRef.nameKey),
    holding: nameParam(holdingRef.category, holdingRef.nameKey),
  }
  const entityRefs: EventEntityRef[] = [
    entityRef('polity', process.aggressorPolityId, 'aggressor', aggressorRef.nameKey),
    entityRef('polity', process.defenderPolityId, 'defender', defenderRef.nameKey),
    entityRef('holding', process.holdingId, 'holding', holdingRef.nameKey),
    ...(holding
      ? [
          entityRef(
            'province',
            holding.provinceId,
            'province',
            state.provinces[holding.provinceId]?.nameKey,
          ),
        ]
      : []),
  ]
  return { messageParams, entityRefs }
}

// §2.7 SEIZURE_STARTED (normal)。execute_seizure Project が prepare_argument を終えた瞬間
//   (createSeizureProcessMut 呼び出し直後) に発行する。
export function buildSeizureStartedInput(
  state: WorldState,
  process: SeizureProcess,
): CreateSimEventInput {
  const { messageParams, entityRefs } = seizureEventParts(state, process)
  return {
    type: 'SEIZURE_STARTED',
    importance: 'normal',
    messageKey: 'seizure.started',
    messageParams,
    entityRefs,
  }
}

// §2.7 SEIZURE_SUCCEEDED (major)。Holding の所有権が実際に移転する重大事象。
export function buildSeizureSucceededInput(
  state: WorldState,
  process: SeizureProcess,
): CreateSimEventInput {
  const { messageParams, entityRefs } = seizureEventParts(state, process)
  return {
    type: 'SEIZURE_SUCCEEDED',
    importance: 'major',
    messageKey: 'seizure.succeeded',
    messageParams,
    entityRefs,
  }
}

// §2.7 SEIZURE_FAILED (normal)。deadline 到達で不発、または War 決着で aggressor 敗北。
export function buildSeizureFailedInput(
  state: WorldState,
  process: SeizureProcess,
): CreateSimEventInput {
  const { messageParams, entityRefs } = seizureEventParts(state, process)
  return {
    type: 'SEIZURE_FAILED',
    importance: 'normal',
    messageKey: 'seizure.failed',
    messageParams,
    entityRefs,
  }
}

// §2.4 SEIZURE_CONTESTED (normal)。防御側が外交劇/戦争へエスカレーションを決断した瞬間。
export function buildSeizureContestedInput(
  state: WorldState,
  process: SeizureProcess,
): CreateSimEventInput {
  const { messageParams, entityRefs } = seizureEventParts(state, process)
  return {
    type: 'SEIZURE_CONTESTED',
    importance: 'normal',
    messageKey: 'seizure.contested',
    messageParams,
    entityRefs,
  }
}

// 発生源 (ClaimOrigin.kind) ごとに文面を出し分ける。conditional spread での drift を避けるため
// (project_event_message_param_coverage) messageParams は origin によらず claimant/holding の
// 固定 2 項目のみとし、messageKey だけを分岐させる。
const CLAIM_CREATED_MESSAGE_KEY: Record<ClaimOrigin['kind'], string> = {
  seizure_loss: 'claim.created_seizure',
  war_loss: 'claim.created_war',
  contract_dissolved: 'claim.created_contract',
}

function claimEventParts(
  state: WorldState,
  claim: Claim,
): { messageParams: EventMessageParams; entityRefs: EventEntityRef[] } {
  const claimantRef = getPolityNameRefForEmit(state, claim.claimantPolityId)
  const holdingRef = getHoldingNameRefForEmit(state, claim.holdingId)
  const holding = state.holdings[claim.holdingId]
  const messageParams: EventMessageParams = {
    claimant: nameParam(claimantRef.category, claimantRef.nameKey),
    holding: nameParam(holdingRef.category, holdingRef.nameKey),
  }
  const entityRefs: EventEntityRef[] = [
    entityRef('polity', claim.claimantPolityId, 'claimant', claimantRef.nameKey),
    entityRef('holding', claim.holdingId, 'holding', holdingRef.nameKey),
    ...(holding
      ? [
          entityRef(
            'province',
            holding.provinceId,
            'province',
            state.provinces[holding.provinceId]?.nameKey,
          ),
        ]
      : []),
  ]
  return { messageParams, entityRefs }
}

// §Claim CLAIM_CREATED (minor)。押領成功 / War 敗北 / 契約解消のいずれかで発行する。
export function buildClaimCreatedInput(state: WorldState, claim: Claim): CreateSimEventInput {
  const { messageParams, entityRefs } = claimEventParts(state, claim)
  return {
    type: 'CLAIM_CREATED',
    importance: 'minor',
    messageKey: CLAIM_CREATED_MESSAGE_KEY[claim.origin.kind],
    messageParams,
    entityRefs,
  }
}

// §Claim CLAIM_EXPIRED (minor)。claimDecaySystem が strength <= 0 に達した Claim に対して発行する。
export function buildClaimExpiredInput(state: WorldState, claim: Claim): CreateSimEventInput {
  const { messageParams, entityRefs } = claimEventParts(state, claim)
  return {
    type: 'CLAIM_EXPIRED',
    importance: 'minor',
    messageKey: 'claim.expired',
    messageParams,
    entityRefs,
  }
}

// ─── ctx-threading 版 (peaceSettlementSystem.ts の immutable ctx パターン専用) ───

function emit(ctx: TickContext, input: CreateSimEventInput): TickContext {
  const { event, ctx: nextCtx } = createSimEvent(ctx, input)
  return { ...nextCtx, events: [...nextCtx.events, event] }
}

export function emitSeizureSucceeded(ctx: TickContext, process: SeizureProcess): TickContext {
  return emit(ctx, buildSeizureSucceededInput(ctx.state, process))
}

export function emitSeizureFailed(ctx: TickContext, process: SeizureProcess): TickContext {
  return emit(ctx, buildSeizureFailedInput(ctx.state, process))
}

export function emitClaimCreated(ctx: TickContext, claim: Claim): TickContext {
  return emit(ctx, buildClaimCreatedInput(ctx.state, claim))
}
