import { hasSeizableNeighbor } from '../selectors/conquestEraSelectors'
import type { TickContext } from './context'
import { createSimEvent } from './context'
import type { GoalId, DecisionReasonId } from '../types/ids'
import { createGoalId, createDecisionReasonId } from '../types/ids'
import type { Goal, GoalKind, DecisionReason, DecisionSubjectRef } from '../types/goal'
import { decisionSubjectKey } from '../types/goal'
import { isLivingPerson } from '../types/person'
import { getPolityTerritorialStatus } from '../types/polity'
import {
  getActiveGoalForOwner,
  getActiveAimsForGoal,
  selectGoalKind,
} from '../selectors/goalSelectors'
import { nameParam, entityRef } from '../types/event'
import type { RngState } from '../rng/rng'
import { clamp } from '../utils/math'
import { getOwnerNameKey, getOwnerNameRefForEmit } from '../utils/ownerNames'

export function runGoalMaintenanceSystem(ctx: TickContext): TickContext {
  let currentCtx = ctx

  // Always abandon goals for inactive owners (runs every 4w)
  currentCtx = abandonGoalsForInactiveOwners(currentCtx)

  // Goal creation/review runs only at annual boundaries
  const absoluteWeek = currentCtx.state.absoluteWeek
  if (absoluteWeek % ctx.config.goalReviewIntervalWeeks !== 0) return currentCtx

  const owners: DecisionSubjectRef[] = []

  for (const [, polity] of Object.entries(currentCtx.state.polities)) {
    if (!polity || !polity.active) continue
    // v0.47.5: titular (称号化) Polity は landless で、達成手段のある目標種類が存在しない
    //   (全 Aim 候補が領地/契約/territorial 前提 → pickPolityAim が常に undefined)。除外しないと
    //   Goal を生成しても 0-aim のまま、goalMinimumDurationWeeks (144週≈3年) ごとに keepScore≈15 <
    //   goalSwitchThreshold(20) で create→abandon を空回りさせる。terminal Goal / orphan reason は
    //   cleanupTerminalDecisions が毎 tick GC するので state 肥大はしないが、無駄な CPU と無意味な
    //   GOAL_CREATED/ABANDONED を生む。意味のある目標を持てない owner に Goal を持たせないのが正しい。
    //   称号化時点の既存 Goal は titularizePolityInline 側で abandon。
    //   v0.71: 継承危機に乗じて territorial に戻った国は (realmCrisisSystem)、次の年次判定で目標を持つ。
    if (getPolityTerritorialStatus(polity) === 'titular') continue
    owners.push({ kind: 'polity', id: polity.id })
  }

  for (const [, house] of Object.entries(currentCtx.state.houses)) {
    if (!house || !house.active) continue
    if (house.kind === 'system') continue
    owners.push({ kind: 'house', id: house.id })
  }

  for (const owner of owners) {
    const existingGoal = getActiveGoalForOwner(currentCtx.state, owner)

    // v0.72: 覇業の時代は、奪える土地が隣にあるかぎり攻撃的拡張を続ける。無い年は通常の見直しに任せる。
    if (
      owner.kind === 'polity' &&
      currentCtx.state.polities[owner.id]?.conquestEra &&
      hasSeizableNeighbor(currentCtx.state, currentCtx.config, owner.id)
    ) {
      if (existingGoal?.kind === 'aggressive_expansion') continue
      if (existingGoal) currentCtx = abandonGoal(currentCtx, existingGoal)
      currentCtx = createGoalForOwner(currentCtx, owner, absoluteWeek, {
        kind: 'aggressive_expansion',
        rng: currentCtx.rng,
      })
      continue
    }

    if (!existingGoal) {
      currentCtx = createGoalForOwner(currentCtx, owner, absoluteWeek)
      continue
    }

    if (absoluteWeek < existingGoal.nextReviewWeek) continue

    currentCtx = reviewGoal(currentCtx, existingGoal, absoluteWeek)
  }

  return currentCtx
}

function createGoalForOwner(
  ctx: TickContext,
  owner: DecisionSubjectRef,
  absoluteWeek: number,
  preselected?: { kind: GoalKind; rng: RngState },
): TickContext {
  const selection = preselected ?? selectGoalKind(ctx.state, ctx.config, owner, ctx.rng)
  if (!selection) return ctx

  const { kind, rng: nextRng } = selection
  let currentCtx = { ...ctx, rng: nextRng }

  const reasonId: DecisionReasonId = createDecisionReasonId(currentCtx.state.nextDecisionReasonId)
  const reason: DecisionReason = {
    id: reasonId,
    owner,
    summaryKey: `decision.reason.goal.${kind}`,
    weight: 1,
    createdWeek: absoluteWeek,
  }

  const goalId: GoalId = createGoalId(currentCtx.state.nextGoalId)
  const goal: Goal = {
    id: goalId,
    owner,
    kind,
    priority: 1,
    progress: 0,
    targetProgress: 100,
    createdWeek: absoluteWeek,
    minimumUntilWeek: absoluteWeek + currentCtx.config.goalMinimumDurationWeeks,
    lastReviewWeek: absoluteWeek,
    nextReviewWeek: absoluteWeek + currentCtx.config.goalReviewIntervalWeeks,
    status: 'active',
    reasonIds: [reasonId],
  }

  const ownerKey = decisionSubjectKey(owner)
  const existingOwnerGoals = currentCtx.state.goalIndex.byOwner[ownerKey] ?? []

  currentCtx = {
    ...currentCtx,
    state: {
      ...currentCtx.state,
      goals: { ...currentCtx.state.goals, [goalId]: goal },
      decisionReasons: { ...currentCtx.state.decisionReasons, [reasonId]: reason },
      goalIndex: {
        byOwner: {
          ...currentCtx.state.goalIndex.byOwner,
          [ownerKey]: [...existingOwnerGoals, goalId],
        },
      },
      nextGoalId: currentCtx.state.nextGoalId + 1,
      nextDecisionReasonId: currentCtx.state.nextDecisionReasonId + 1,
    },
  }

  const ownerNameKey = getOwnerNameKey(currentCtx.state, owner)
  const { event, ctx: evCtx } = createSimEvent(currentCtx, {
    type: 'GOAL_CREATED',
    importance: 'minor',
    messageKey: 'goal.created',
    messageParams: {
      owner: nameParam(getOwnerNameRefForEmit(currentCtx.state, owner).category, ownerNameKey),
      kind,
    },
    entityRefs: [entityRef(owner.kind, owner.id, 'owner', ownerNameKey)],
  })
  currentCtx = { ...evCtx, events: [...evCtx.events, event] }

  return currentCtx
}

function reviewGoal(ctx: TickContext, goal: Goal, absoluteWeek: number): TickContext {
  let currentCtx = ctx

  if (absoluteWeek < goal.minimumUntilWeek) {
    const updatedGoal: Goal = {
      ...goal,
      lastReviewWeek: absoluteWeek,
      nextReviewWeek: absoluteWeek + currentCtx.config.goalReviewIntervalWeeks,
    }
    return {
      ...currentCtx,
      state: {
        ...currentCtx.state,
        goals: { ...currentCtx.state.goals, [goal.id]: updatedGoal },
      },
    }
  }

  const activeAims = getActiveAimsForGoal(currentCtx.state, goal.id)
  const goalAgeYears = (absoluteWeek - goal.createdWeek) / currentCtx.config.goalReviewIntervalWeeks
  // v0.43: 「進行中の Aim があるか」のボーナスは並列 Aim 数で増やさない (clamp to 1)。
  // 多数の Aim が keepScore を吊り上げて Goal が永久固定されるのを防ぐ。
  const hasActiveAimBonus = Math.min(activeAims.length, 1) * 10
  // v0.70: 年齢の加点だけでは古い方針が永久に残るので、成果の無い年が続いた分を差し引く。
  const barrenYears =
    (absoluteWeek - (goal.lastProgressWeek ?? goal.createdWeek)) /
    currentCtx.config.goalReviewIntervalWeeks
  const stagnationPenalty =
    Math.max(0, barrenYears - currentCtx.config.goalStagnationGraceYears) *
    currentCtx.config.goalStagnationPenaltyPerYear
  const baseKeepScore = goal.progress * 0.5 + hasActiveAimBonus + clamp(goalAgeYears, 0, 10) * 5
  const threshold = currentCtx.config.goalSwitchThreshold

  // 停滞が理由の見直しでは別の方針に替える。替える先が無ければ今の方針を続ける。
  const replacement =
    baseKeepScore > threshold && baseKeepScore - stagnationPenalty <= threshold
      ? selectGoalKind(currentCtx.state, currentCtx.config, goal.owner, currentCtx.rng, goal.kind)
      : undefined

  if (baseKeepScore > threshold && !replacement) {
    const updatedGoal: Goal = {
      ...goal,
      lastReviewWeek: absoluteWeek,
      nextReviewWeek: absoluteWeek + currentCtx.config.goalReviewIntervalWeeks,
    }
    currentCtx = {
      ...currentCtx,
      state: {
        ...currentCtx.state,
        goals: { ...currentCtx.state.goals, [goal.id]: updatedGoal },
      },
    }

    const ownerNameKey = getOwnerNameKey(currentCtx.state, goal.owner)
    const { event, ctx: evCtx } = createSimEvent(currentCtx, {
      type: 'GOAL_REVIEWED',
      importance: 'minor',
      messageKey: 'goal.reviewed',
      messageParams: {
        owner: nameParam(
          getOwnerNameRefForEmit(currentCtx.state, goal.owner).category,
          ownerNameKey,
        ),
        kind: goal.kind,
      },
      entityRefs: [entityRef(goal.owner.kind, goal.owner.id, 'owner', ownerNameKey)],
    })
    currentCtx = { ...evCtx, events: [...evCtx.events, event] }

    return currentCtx
  }

  // Abandon and replace
  currentCtx = abandonGoal(currentCtx, goal)
  currentCtx = createGoalForOwner(currentCtx, goal.owner, absoluteWeek, replacement)

  return currentCtx
}

function abandonGoal(ctx: TickContext, goal: Goal): TickContext {
  let currentCtx = ctx
  const updatedGoal: Goal = { ...goal, status: 'abandoned' }
  currentCtx = {
    ...currentCtx,
    state: {
      ...currentCtx.state,
      goals: { ...currentCtx.state.goals, [goal.id]: updatedGoal },
    },
  }

  // Also abandon active aims under this goal
  const activeAims = getActiveAimsForGoal(currentCtx.state, goal.id)
  for (const aim of activeAims) {
    const updatedAim = { ...aim, status: 'abandoned' as const }
    currentCtx = {
      ...currentCtx,
      state: {
        ...currentCtx.state,
        aims: { ...currentCtx.state.aims, [aim.id]: updatedAim },
      },
    }
  }

  const ownerNameKey = getOwnerNameKey(currentCtx.state, goal.owner)
  const { event, ctx: evCtx } = createSimEvent(currentCtx, {
    type: 'GOAL_ABANDONED',
    importance: 'minor',
    messageKey: 'goal.abandoned',
    messageParams: {
      owner: nameParam(getOwnerNameRefForEmit(currentCtx.state, goal.owner).category, ownerNameKey),
      kind: goal.kind,
    },
    entityRefs: [entityRef(goal.owner.kind, goal.owner.id, 'owner', ownerNameKey)],
  })
  currentCtx = { ...evCtx, events: [...evCtx.events, event] }

  return currentCtx
}

function abandonGoalsForInactiveOwners(ctx: TickContext): TickContext {
  let currentCtx = ctx

  for (const [, goal] of Object.entries(currentCtx.state.goals)) {
    if (!goal || goal.status !== 'active') continue
    const isActive = isOwnerActive(currentCtx, goal.owner)
    if (!isActive) {
      currentCtx = abandonGoal(currentCtx, goal)
    }
  }

  return currentCtx
}

function isOwnerActive(ctx: TickContext, owner: DecisionSubjectRef): boolean {
  if (owner.kind === 'polity') {
    const polity = ctx.state.polities[owner.id]
    return polity !== undefined && polity.active
  }
  if (owner.kind === 'house') {
    const house = ctx.state.houses[owner.id]
    return house !== undefined && house.active && house.kind !== 'system'
  }
  if (owner.kind === 'person') {
    return isLivingPerson(ctx.state.persons[owner.id])
  }
  return false
}
