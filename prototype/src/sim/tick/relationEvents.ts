import type { TickContext, CreateSimEventInput } from './context'
import { createSimEvent } from './context'
import type { WorldState } from '../types/world'
import { nameParam, entityRef } from '../types/event'
import { getHouseNameRefForEmit } from '../selectors/nameRefSelectors'
import {
  recordHostileActMut,
  type HostileActInput,
  type RelationTransition,
} from '../mutations/hostilityMutations'

// v0.66 関係性レイヤー (relation-layer-design.md §4): 閾値跨ぎイベントの共有 builder。
//   mutable draft パターンの system は recordHostileActMut + buildRelationTransitionInput を
//   直接使い、immutable ctx パターンの system (peaceSettlement / diplomaticPlayLandTax) は
//   recordHostileActCtx を使う。

export function buildRelationTransitionInput(
  state: WorldState,
  transition: RelationTransition,
): CreateSimEventInput {
  const fromRef = getHouseNameRefForEmit(state, transition.fromHouseId)
  const toRef = getHouseNameRefForEmit(state, transition.toHouseId)
  return {
    type: transition.newLabel === 'feud' ? 'RELATION_BECAME_FEUD' : 'RELATION_BECAME_HOSTILE',
    importance: transition.newLabel === 'feud' ? 'major' : 'normal',
    messageKey: transition.newLabel === 'feud' ? 'relation.became_feud' : 'relation.became_hostile',
    messageParams: {
      from: nameParam(fromRef.category, fromRef.nameKey),
      to: nameParam(toRef.category, toRef.nameKey),
    },
    entityRefs: [
      entityRef('house', transition.fromHouseId, 'from', fromRef.nameKey),
      entityRef('house', transition.toHouseId, 'to', toRef.nameKey),
    ],
  }
}

// v0.66: RelationTransition[] を RELATION_BECAME_HOSTILE/FEUD として順に emit する共有 helper。
//   mutable draft パターン (peaceSettlementSystem の applySeizureResolution・warCreationSystem) と
//   recordHostileActCtx の両方から使う。
export function emitRelationTransitions(
  ctx: TickContext,
  transitions: RelationTransition[],
): TickContext {
  let next = ctx
  for (const tr of transitions) {
    const { event, ctx: nextCtx } = createSimEvent(
      next,
      buildRelationTransitionInput(next.state, tr),
    )
    next = { ...nextCtx, events: [...nextCtx.events, event] }
  }
  return next
}

// immutable ctx パターン用: persons を clone → 書き込み → transition を emit。
export function recordHostileActCtx(ctx: TickContext, input: HostileActInput): TickContext {
  const draft: WorldState = { ...ctx.state, persons: { ...ctx.state.persons } }
  const transitions = recordHostileActMut(draft, ctx.config, input)
  return emitRelationTransitions({ ...ctx, state: draft }, transitions)
}
