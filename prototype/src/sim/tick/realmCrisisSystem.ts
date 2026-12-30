import type { TickContext, CreateSimEventInput } from './context'
import { createSimEvent, makePolityId } from './context'
import { randomFloat } from '../rng/rng'
import type { EventMessageParams } from '../types/event'
import { entityRef, nameParam } from '../types/event'
import type { HouseId, PersonId, PolityId } from '../types/ids'
import type { Polity, PolityRank, RealmCrisis } from '../types/polity'
import { getPolityTerritorialStatus } from '../types/polity'
import type { SecessionResult } from '../mutations/secessionMutations'
import { partitionRealm, restorePolity } from '../mutations/secessionMutations'
import {
  calcRealmCrisisSeverity,
  calcRestorationChance,
  getRestorationCandidates,
  selectPartitionContracts,
} from '../selectors/realmCrisisSelectors'
import { getHouseLeader, getPolityLeaderOrOwnerHouseLeader } from '../selectors/officeSelectors'
import { getPolityNameRefForEmit } from '../selectors/nameRefSelectors'
import { emitClaimCreated } from './seizureClaimEvents'
import { buildRelationTransitionInput } from './relationEvents'

// v0.71 継承危機: 他国の土地を多く抱えた国の代替わりで始まる不安定な期間。
//   期間中は新たな拡張が止まり (goalSelectors)、旧国の復活と後継争いによる分裂が起こりうる。

export const REALM_CRISIS_CHECK_INTERVAL_WEEKS = 12

function emit(ctx: TickContext, input: CreateSimEventInput): TickContext {
  const { event, ctx: next } = createSimEvent(ctx, input)
  return { ...next, events: [...next.events, event] }
}

function setPolity(ctx: TickContext, polity: Polity): TickContext {
  return {
    ...ctx,
    state: { ...ctx.state, polities: { ...ctx.state.polities, [polity.id]: polity } },
  }
}

function polityName(ctx: TickContext, polityId: PolityId) {
  const ref = getPolityNameRefForEmit(ctx.state, polityId)
  return nameParam(ref.category, ref.nameKey)
}

// 名前は発生時点のものを控える (後で国や人物の記録が消えても年代記から参照できるように)。
function polityRef(ctx: TickContext, polityId: PolityId, role: string) {
  return entityRef('polity', polityId, role, getPolityNameRefForEmit(ctx.state, polityId).nameKey)
}

function rulerRef(ctx: TickContext, personId: PersonId) {
  return entityRef('person', personId, 'ruler', ctx.state.persons[personId]?.nameKey)
}

function rulerName(ctx: TickContext, personId: PersonId) {
  return nameParam('person', ctx.state.persons[personId]?.nameKey ?? personId)
}

// 当主の死による代替わりの直後に呼ぶ。危機が深ければ、その家が治める国ごとに危機を記録する。
//   危機の最中に再び代替わりした場合は、深い方を引き継いで期間を取り直す。
export function startRealmCrisesAfterSuccession(
  ctx: TickContext,
  input: {
    houseId: HouseId
    previousLeaderId: PersonId | undefined
    successorId: PersonId
    contenderPersonId?: PersonId
  },
): TickContext {
  let next = ctx
  for (const polityId of ctx.state.polityIndex.byOwnerHouse[input.houseId] ?? []) {
    const polity = next.state.polities[polityId]
    if (!polity?.active) continue
    const severity = calcRealmCrisisSeverity(next.state, next.config, {
      polityId,
      previousLeaderId: input.previousLeaderId,
      successorId: input.successorId,
      contested: input.contenderPersonId !== undefined,
    })
    if (severity === undefined || severity < next.config.realmCrisisThreshold) continue
    const startedWeek = next.state.absoluteWeek
    next = setPolity(next, {
      ...polity,
      realmCrisis: {
        startedWeek,
        endsWeek: startedWeek + next.config.realmCrisisDurationWeeks,
        severity: Math.max(severity, polity.realmCrisis?.severity ?? 0),
        ...(input.contenderPersonId !== undefined && {
          contenderPersonId: input.contenderPersonId,
        }),
      },
    })
    next = emit(next, {
      type: 'REALM_CRISIS_STARTED',
      importance: 'critical',
      messageKey: 'polity.realm_crisis_started',
      messageParams: {
        polity: polityName(next, polityId),
        ruler: rulerName(next, input.successorId),
      },
      entityRefs: [
        polityRef(next, polityId, 'polity'),
        rulerRef(next, input.successorId),
        entityRef('house', input.houseId, 'house', next.state.houses[input.houseId]?.nameKey),
      ],
    })
  }
  return next
}

export function runRealmCrisisSystem(ctx: TickContext): TickContext {
  let next = ctx
  for (const polityId of (Object.keys(ctx.state.polities) as PolityId[]).sort()) {
    const polity = next.state.polities[polityId]
    if (!polity?.realmCrisis) continue
    const collapsed = !polity.active || getPolityTerritorialStatus(polity) === 'titular'
    if (collapsed || next.state.absoluteWeek >= polity.realmCrisis.endsWeek) {
      next = endCrisis(next, polity, !collapsed)
      continue
    }
    // 始まったその週には何も起こさない (当主交代の直後に国が割れるのを避ける)。
    if (next.state.absoluteWeek === polity.realmCrisis.startedWeek) continue
    next = runPartition(next, polityId)
    next = runRestorations(next, polityId)
  }
  return next
}

function endCrisis(ctx: TickContext, polity: Polity, survived: boolean): TickContext {
  const rest: Polity = { ...polity }
  delete rest.realmCrisis
  const next = setPolity(ctx, rest)
  if (!survived) return next
  const rulerId = getPolityLeaderOrOwnerHouseLeader(next.state, polity.id)
  const messageParams: EventMessageParams = { polity: polityName(next, polity.id) }
  if (rulerId) messageParams.ruler = rulerName(next, rulerId)
  return emit(next, {
    type: 'REALM_CRISIS_ENDED',
    importance: 'major',
    messageKey: rulerId ? 'polity.realm_crisis_ended' : 'polity.realm_crisis_ended_no_ruler',
    messageParams,
    entityRefs: [
      polityRef(next, polity.id, 'polity'),
      ...(rulerId ? [rulerRef(next, rulerId)] : []),
    ],
  })
}

function runRestorations(ctx: TickContext, empirePolityId: PolityId): TickContext {
  let next = ctx
  const polityIds = getRestorationCandidates(ctx.state, ctx.config, empirePolityId).map(
    (c) => c.polityId,
  )
  for (const polityId of polityIds) {
    // 旧領が重なる国が先に独立していれば土地が減っているため、1 国ごとに取り戻せる土地を求め直す。
    const candidate = getRestorationCandidates(next.state, next.config, empirePolityId).find(
      (c) => c.polityId === polityId,
    )
    if (!candidate) continue
    const chance = calcRestorationChance(next.state, next.config, empirePolityId, candidate)
    const { value, rng } = randomFloat(next.rng)
    next = { ...next, rng }
    if (value >= chance) continue
    const result = restorePolity(next.state, next.config, empirePolityId, candidate)
    next = applySecession(next, result, {
      type: 'POLITY_RESTORED',
      empirePolityId,
      polityId: candidate.polityId,
      leaderId: candidate.leaderId,
    })
  }
  return next
}

// 後継争いの決着。危機ごとに 1 回だけ判定する。
function runPartition(ctx: TickContext, empirePolityId: PolityId): TickContext {
  const empire = ctx.state.polities[empirePolityId]
  const contenderPersonId = empire?.realmCrisis?.contenderPersonId
  if (!empire?.realmCrisis || contenderPersonId === undefined) return ctx
  const crisis: RealmCrisis = { ...empire.realmCrisis }
  delete crisis.contenderPersonId
  const { value, rng } = randomFloat(ctx.rng)
  const next = setPolity({ ...ctx, rng }, { ...empire, realmCrisis: crisis })
  if (value >= next.config.realmPartitionChance) return next

  const contender = next.state.persons[contenderPersonId]
  const houseId = empire.ownerHouseId
  if (!contender?.alive || houseId === undefined || contender.houseId !== houseId) return next
  // 判定までの間に当主や他国の君主になっていれば、もう争う立場にない。
  if (getHouseLeader(next.state, houseId) === contenderPersonId) return next
  const leadsAnotherPolity = (
    next.state.officeIndex.byHolderPerson[contenderPersonId as string] ?? []
  ).some((id) => {
    const office = next.state.officeAssignments[id]
    return office?.active && office.role === 'leader'
  })
  if (leadsAnotherPolity) return next

  const rank = Math.min(5, empire.rank + 1) as PolityRank
  const contracts = selectPartitionContracts(next.state, next.config, empirePolityId, rank)
  if (contracts.length === 0) return next
  const { id: newPolityId, ctx: withId } = makePolityId(next)
  const result = partitionRealm(
    { ...withId.state, nextHouseIndex: withId.nextHouseIndex },
    withId.config,
    { empirePolityId, contenderPersonId, newPolityId, rank, contracts },
  )
  if (!result) return next
  return applySecession(
    { ...withId, nextHouseIndex: result.state.nextHouseIndex ?? withId.nextHouseIndex },
    result,
    {
      type: 'REALM_PARTITIONED',
      empirePolityId,
      polityId: newPolityId,
      leaderId: contenderPersonId,
    },
  )
}

function applySecession(
  ctx: TickContext,
  result: SecessionResult,
  input: {
    type: 'POLITY_RESTORED' | 'REALM_PARTITIONED'
    empirePolityId: PolityId
    polityId: PolityId
    leaderId: PersonId
  },
): TickContext {
  let next: TickContext = { ...ctx, state: result.state }
  next = emit(next, {
    type: input.type,
    importance: 'critical',
    messageKey: input.type === 'POLITY_RESTORED' ? 'polity.restored' : 'polity.partitioned',
    messageParams: {
      polity: polityName(next, input.polityId),
      empire: polityName(next, input.empirePolityId),
      ruler: rulerName(next, input.leaderId),
    },
    entityRefs: [
      polityRef(next, input.polityId, 'polity'),
      polityRef(next, input.empirePolityId, 'empire'),
      rulerRef(next, input.leaderId),
    ],
  })
  for (const claimId of result.claimIds) {
    const claim = next.state.claims[claimId]
    if (claim) next = emitClaimCreated(next, claim)
  }
  for (const transition of result.transitions) {
    next = emit(next, buildRelationTransitionInput(next.state, transition))
  }
  return next
}
