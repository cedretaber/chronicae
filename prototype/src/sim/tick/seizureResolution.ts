import type { TickContext, CreateSimEventInput } from './context'
import { createSimEvent } from './context'
import type { WorldState } from '../types/world'
import type { SimulationConfig } from '../config/defaultConfig'
import type { SeizureProcessId } from '../types/ids'
import type { SeizureProcess } from '../types/seizureProcess'
import { nameParam, entityRef } from '../types/event'
import { getOwnerNameKey, getOwnerNameRefForEmit } from '../utils/ownerNames'
import { resolveSeizureSuccessMut, resolveSeizureFailureMut } from '../mutations/seizureMutations'
import { recordHostileActMut } from '../mutations/hostilityMutations'
import {
  buildSeizureSucceededInput,
  buildSeizureFailedInput,
  buildClaimCreatedInput,
} from './seizureClaimEvents'
import { buildRelationTransitionInput } from './relationEvents'

// v0.68: 押領の決着 (土地移転・請求権・恨み・イベント) を 1 箇所にまとめる。
//   押領の成立は、期間内の達成・最後通牒への屈服・戦争の勝利の 3 経路から呼ばれる。

export type SeizureOutcome = 'succeeded' | 'failed'

// ws は draftForSeizureResolution 相当の slice を複製済みであること。
// 土地を移せない場合は 'succeeded' を要求されても失敗として決着させる。返り値 = 成立したか。
export function resolveSeizureMut(
  ws: WorldState,
  config: SimulationConfig,
  seizureProcessId: SeizureProcessId,
  outcome: SeizureOutcome,
  emitEvent: (input: CreateSimEventInput) => void,
): boolean {
  const process = ws.seizureProcesses[seizureProcessId]
  if (!process || (process.status !== 'active' && process.status !== 'contested')) return false

  const result =
    outcome === 'succeeded'
      ? resolveSeizureSuccessMut(ws, config, seizureProcessId, ws.absoluteWeek)
      : undefined

  if (!result) {
    resolveSeizureFailureMut(ws, config, seizureProcessId, ws.absoluteWeek)
    emitEvent(buildSeizureFailedInput(ws, process))
    const transitions = recordHostileActMut(ws, config, {
      kind: 'seizure_repelled',
      aggressorPolityId: process.aggressorPolityId,
      victimPolityId: process.defenderPolityId,
    })
    for (const tr of transitions) emitEvent(buildRelationTransitionInput(ws, tr))
    return false
  }

  emitEvent(buildSeizureSucceededInput(ws, process))
  succeedSeizureAimMut(ws, process, emitEvent)
  for (const claimId of result.claimIds) {
    const claim = ws.claims[claimId]
    if (claim) emitEvent(buildClaimCreatedInput(ws, claim))
  }
  // 間に挟まれて権利を失った領主も、押領側への恨みを抱く。
  for (const victimPolityId of result.displacedPolityIds) {
    const transitions = recordHostileActMut(ws, config, {
      kind: 'seizure_succeeded',
      aggressorPolityId: process.aggressorPolityId,
      victimPolityId,
    })
    for (const tr of transitions) emitEvent(buildRelationTransitionInput(ws, tr))
  }
  return true
}

// v0.69: 土地を奪えた時点で、押領を企てた目標 (seize_holding) を達成とする。
//   以前は押領 Project の完了で進めていたため、奪取に失敗しても目標が進み、成功しても達成にならなかった。
function succeedSeizureAimMut(
  ws: WorldState,
  process: SeizureProcess,
  emitEvent: (input: CreateSimEventInput) => void,
): void {
  const aim = ws.aims[process.aimId]
  if (!aim || aim.status !== 'active' || aim.kind !== 'seize_holding') return
  ws.aims[aim.id] = {
    ...aim,
    progress: aim.targetProgress,
    successfulProjectCount: aim.successfulProjectCount + 1,
    status: 'succeeded',
  }
  const ownerNameKey = getOwnerNameKey(ws, aim.owner)
  emitEvent({
    type: 'AIM_SUCCEEDED',
    importance: 'minor',
    messageKey: 'aim.succeeded',
    messageParams: {
      owner: nameParam(getOwnerNameRefForEmit(ws, aim.owner).category, ownerNameKey),
      kind: aim.kind,
    },
    entityRefs: [entityRef(aim.owner.kind, aim.owner.id, 'owner', ownerNameKey)],
  })
}

// resolveSeizureMut が書き込む slice をすべて複製した draft を作る。
export function draftForSeizureResolution(state: WorldState): WorldState {
  return {
    ...state,
    persons: { ...state.persons },
    seizureProcesses: { ...state.seizureProcesses },
    aims: { ...state.aims },
    seizureProcessIndex: {
      byHolding: { ...state.seizureProcessIndex.byHolding },
      byAggressor: { ...state.seizureProcessIndex.byAggressor },
      byDefender: { ...state.seizureProcessIndex.byDefender },
    },
    holdings: { ...state.holdings },
    claims: { ...state.claims },
    claimIndex: {
      byClaimant: { ...state.claimIndex.byClaimant },
      byHolding: { ...state.claimIndex.byHolding },
    },
    pressures: { ...state.pressures },
    pressureIndex: {
      byTarget: { ...state.pressureIndex.byTarget },
      bySource: { ...state.pressureIndex.bySource },
      byDiplomaticPlay: { ...state.pressureIndex.byDiplomaticPlay },
      byProject: { ...state.pressureIndex.byProject },
    },
    projects: { ...state.projects },
    projectIndex: {
      byOwner: { ...state.projectIndex.byOwner },
      byAim: { ...state.projectIndex.byAim },
      byParentProject: { ...state.projectIndex.byParentProject },
      byCreatorPerson: { ...state.projectIndex.byCreatorPerson },
      bySupervisorPerson: { ...state.projectIndex.bySupervisorPerson },
      byRelatedEntity: { ...state.projectIndex.byRelatedEntity },
    },
  }
}

export function resolveSeizureCtx(
  ctx: TickContext,
  seizureProcessId: SeizureProcessId,
  outcome: SeizureOutcome,
): { ctx: TickContext; succeeded: boolean } {
  const ws = draftForSeizureResolution(ctx.state)
  const inputs: CreateSimEventInput[] = []
  const succeeded = resolveSeizureMut(ws, ctx.config, seizureProcessId, outcome, (input) =>
    inputs.push(input),
  )
  let next: TickContext = { ...ctx, state: ws }
  for (const input of inputs) {
    const { event, ctx: ctxEv } = createSimEvent(next, input)
    next = { ...ctxEv, events: [...ctxEv.events, event] }
  }
  return { ctx: next, succeeded }
}
