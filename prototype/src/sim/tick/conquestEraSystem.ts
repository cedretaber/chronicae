import type { TickContext, CreateSimEventInput } from './context'
import { createSimEvent } from './context'
import { entityRef, nameParam } from '../types/event'
import type { PersonId, PolityId } from '../types/ids'
import type { ConquestEra, Polity } from '../types/polity'
import { getPolityTerritorialStatus } from '../types/polity'
import { getPolityLeader } from '../selectors/officeSelectors'
import { getPolityHoldingCount } from '../selectors/landContractSelectors'
import { getPolityNameRefForEmit } from '../selectors/nameRefSelectors'
import { planConquestEra } from '../selectors/conquestEraSelectors'

// v0.72 覇業の時代: 有能で野心のある当主の治世だけ、国の力と行動の速さが上がる。
//   能力は年齢で伸びるため、始まりは即位の時でなく年 1 回判定する。
//   一度始まれば、能力が衰えても当主の在位中は続く。
export function runConquestEraSystem(ctx: TickContext): TickContext {
  const isAnnual = ctx.state.absoluteWeek % ctx.config.goalReviewIntervalWeeks === 0
  let next = ctx
  for (const polityId of (Object.keys(ctx.state.polities) as PolityId[]).sort()) {
    const polity = next.state.polities[polityId]
    if (!polity) continue
    if (polity.conquestEra) {
      if (isEraOver(next, polity)) next = endEra(next, polity)
    }
    if (!isAnnual || next.state.polities[polityId]?.conquestEra) continue
    const era = planConquestEra(next.state, next.config, polityId)
    if (era) next = startEra(next, polityId, era)
  }
  return next
}

function isEraOver(ctx: TickContext, polity: Polity): boolean {
  return (
    !polity.active ||
    polity.realmCrisis !== undefined ||
    getPolityTerritorialStatus(polity) === 'titular' ||
    getPolityLeader(ctx.state, polity.id) !== polity.conquestEra?.rulerPersonId
  )
}

function startEra(ctx: TickContext, polityId: PolityId, era: ConquestEra): TickContext {
  const polity = ctx.state.polities[polityId]
  if (!polity) return ctx
  const next = setPolity(ctx, { ...polity, conquestEra: era })
  const names = eraNames(next, polityId, era.rulerPersonId)
  return emit(next, {
    type: 'CONQUEST_ERA_STARTED',
    importance: 'critical',
    messageKey: 'polity.conquest_era_started',
    messageParams: {
      polity: names.polity,
      ruler: names.ruler,
    },
    entityRefs: names.refs,
  })
}

function endEra(ctx: TickContext, polity: Polity): TickContext {
  const era = polity.conquestEra
  if (!era) return ctx
  const rest: Polity = { ...polity }
  delete rest.conquestEra
  const next = setPolity(ctx, rest)
  if (!polity.active) return next
  const names = eraNames(next, polity.id, era.rulerPersonId)
  return emit(next, {
    type: 'CONQUEST_ERA_ENDED',
    importance: 'major',
    messageKey: 'polity.conquest_era_ended',
    messageParams: {
      polity: names.polity,
      ruler: names.ruler,
      from: era.startHoldingCount,
      to: getPolityHoldingCount(next.state, polity.id),
    },
    entityRefs: names.refs,
  })
}

function eraNames(ctx: TickContext, polityId: PolityId, rulerId: PersonId) {
  const polityRef = getPolityNameRefForEmit(ctx.state, polityId)
  const rulerNameKey = ctx.state.persons[rulerId]?.nameKey
  return {
    polity: nameParam(polityRef.category, polityRef.nameKey),
    ruler: nameParam('person', rulerNameKey ?? rulerId),
    refs: [
      entityRef('polity', polityId, 'polity', polityRef.nameKey),
      entityRef('person', rulerId, 'ruler', rulerNameKey),
    ],
  }
}

function setPolity(ctx: TickContext, polity: Polity): TickContext {
  return {
    ...ctx,
    state: { ...ctx.state, polities: { ...ctx.state.polities, [polity.id]: polity } },
  }
}

function emit(ctx: TickContext, input: CreateSimEventInput): TickContext {
  const { event, ctx: next } = createSimEvent(ctx, input)
  return { ...next, events: [...next.events, event] }
}
