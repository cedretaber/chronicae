import type { TickContext } from './context'
import type { CreateSimEventInput } from './context'
import type { SimEvent, EventMessageParams } from '../types/event'
import { nameParam, entityRef } from '../types/event'
import type { DecisionSubjectRef } from '../types/goal'
import type { WorldState } from '../types/world'
import type { EventId, PersonId } from '../types/ids'
import type {
  LandClaimProject,
  ContractRevisionProject,
  RespondToPressureProject,
} from '../types/project'
import {
  getProjectCompletionBlocker,
  getProjectCompletionCost,
  resolveSupervisorReplacement,
} from '../selectors/projectSelectors'
import { getOwnerNameKey, getOwnerNameRefForEmit } from '../utils/ownerNames'
import {
  removeProjectFromIndexMut,
  addProjectToIndexMut,
  isDiplomaticProjectKind,
} from '../mutations/projectMutations'
import { TERMINAL_DIPLOMATIC_PLAY_STATUSES } from '../types/diplomaticPlay'

const TERMINAL_PLAY_SET = new Set(TERMINAL_DIPLOMATIC_PLAY_STATUSES)

// 国庫や家産の回復、担当者の確保を待つ stage。
const TREASURY_WAIT_STAGES: ReadonlySet<string> = new Set([
  'find_supervisor',
  'secure_budget',
  'raise_funds',
])

export function runProjectMaintenanceSystem(ctx: TickContext): TickContext {
  const absoluteWeek = ctx.state.absoluteWeek
  const config = ctx.config

  const ws: WorldState = {
    ...ctx.state,
    projects: { ...ctx.state.projects },
    projectIndex: {
      byOwner: { ...ctx.state.projectIndex.byOwner },
      byAim: { ...ctx.state.projectIndex.byAim },
      byParentProject: { ...ctx.state.projectIndex.byParentProject },
      byCreatorPerson: { ...ctx.state.projectIndex.byCreatorPerson },
      bySupervisorPerson: { ...ctx.state.projectIndex.bySupervisorPerson },
      byRelatedEntity: { ...ctx.state.projectIndex.byRelatedEntity },
    },
    aims: { ...ctx.state.aims },
    polities: { ...ctx.state.polities },
    holdingOfficeAssignments: { ...ctx.state.holdingOfficeAssignments },
    holdingOfficeIndex: {
      byHolding: { ...ctx.state.holdingOfficeIndex.byHolding },
      byHolderPerson: { ...ctx.state.holdingOfficeIndex.byHolderPerson },
      byAppointingPolity: { ...ctx.state.holdingOfficeIndex.byAppointingPolity },
    },
  }

  const newEvents: SimEvent[] = []
  let nextEventIndex = ctx.nextEventIndex

  function emitEvent(input: CreateSimEventInput): void {
    const id = `e-${ws.absoluteWeek}-${nextEventIndex}` as EventId
    nextEventIndex++
    newEvents.push({
      id,
      year: ws.currentYear,
      weekOfYear: ws.currentWeekOfYear,
      type: input.type,
      importance: input.importance,
      messageKey: input.messageKey,
      messageParams: input.messageParams,
      entityRefs: input.entityRefs ?? [],
      reasons: input.reasons ?? [],
      effects: input.effects ?? [],
    })
  }

  // v0.69: この tick に完了した Project が、後段の ProjectOutcomeSystem で家から支払う予定の額。
  const reservedCostByHouse = new Map<string, number>()

  for (const [, origProject] of Object.entries(ws.projects)) {
    if (!origProject || origProject.status !== 'active') continue
    const project = origProject

    // 1. Owner disappeared → cancelled
    if (!isOwnerActive(ws, project.owner)) {
      ws.projects[project.id] = {
        ...project,
        status: 'cancelled',
        terminalReason: 'owner_inactive',
      }
      emitProjectEvent(
        ws,
        project.owner,
        'PROJECT_CANCELLED',
        'project.cancelled.owner_inactive',
        project.kind,
        emitEvent,
      )
      continue
    }

    // 2. Origin aim non-active → cancelled
    if (project.origin.kind === 'aim') {
      const aim = ws.aims[project.origin.aimId]
      if (!aim || aim.status !== 'active') {
        ws.projects[project.id] = {
          ...project,
          status: 'cancelled',
          terminalReason: 'aim_terminal',
        }
        emitProjectEvent(
          ws,
          project.owner,
          'PROJECT_CANCELLED',
          'project.cancelled.aim_terminal',
          project.kind,
          emitEvent,
        )
        continue
      }
    }

    // 3. Supervisor dead → re-select, fail if can't
    const supervisor = ws.persons[project.supervisorPersonId]
    if (!supervisor || !supervisor.alive || supervisor.kind === 'placeholder') {
      const replacement = resolveSupervisorReplacement(ws, config, project)
      if (replacement.kind === 'replaced') {
        removeProjectFromIndexMut(ws, project)
        const updated = { ...project, supervisorPersonId: replacement.supervisorPersonId }
        ws.projects[project.id] = updated
        addProjectToIndexMut(ws, updated)
        continue
      }
      if (replacement.kind === 'beneficiary_dead') {
        ws.projects[project.id] = {
          ...project,
          status: 'cancelled',
          terminalReason: 'beneficiary_dead',
        }
        emitProjectEvent(
          ws,
          project.owner,
          'PROJECT_CANCELLED',
          'project.cancelled.beneficiary_dead',
          project.kind,
          emitEvent,
        )
        continue
      }
      ws.projects[project.id] = { ...project, status: 'failed', terminalReason: 'no_supervisor' }
      emitProjectEvent(
        ws,
        project.owner,
        'PROJECT_FAILED',
        'project.failed.no_supervisor',
        project.kind,
        emitEvent,
      )
      continue
    }

    // 3b. Budget 枯渇 (budget 持ち 5 種)。v0.60: 即失敗でなく raise_funds へ back-edge し、
    //   進捗を保ったまま資金集めラウンドへ移す。ラウンド上限到達時のみ budget_exhausted で失敗する
    //   (終了保証: 最大ラウンド)。次 tick の projectStageSystem.resolveRaiseFunds が集金して final へ戻す。
    if (
      ((project.kind === 'develop_holding' && project.currentStageKey === 'execute_project') ||
        (project.kind === 'develop_real_estate' && project.currentStageKey === 'execute_project') ||
        (project.kind === 'acquire_real_estate' && project.currentStageKey === 'execute_project') ||
        (project.kind === 'upgrade_owned_real_estate' &&
          project.currentStageKey === 'execute_project') ||
        (project.kind === 'handle_crisis' && project.currentStageKey === 'mitigate')) &&
      project.budget.remaining <= 0 &&
      project.progress < project.targetProgress
    ) {
      const rounds = project.fundingRoundCount ?? 0
      if (rounds < config.projectMaxFundingRounds) {
        ws.projects[project.id] = { ...project, currentStageKey: 'raise_funds' }
        continue
      }
      ws.projects[project.id] = { ...project, status: 'failed', terminalReason: 'budget_exhausted' }
      emitProjectEvent(
        ws,
        project.owner,
        'PROJECT_FAILED',
        'project.failed.budget',
        project.kind,
        emitEvent,
      )
      continue
    }

    // 3c. Diplomatic project in negotiate stage: play must exist and be active
    if (isDiplomaticProjectKind(project.kind) && project.currentStageKey === 'negotiate') {
      const dpProject = project as
        | LandClaimProject
        | ContractRevisionProject
        | RespondToPressureProject
      const dpPlayId = dpProject.diplomaticPlayId
      if (dpPlayId) {
        const play = ws.diplomaticPlays[dpPlayId]
        if (
          !play ||
          TERMINAL_PLAY_SET.has(play.status as (typeof TERMINAL_DIPLOMATIC_PLAY_STATUSES)[number])
        ) {
          ws.projects[project.id] = {
            ...project,
            status: 'cancelled',
            terminalReason: 'play_terminal',
          }
          emitProjectEvent(
            ws,
            project.owner,
            'PROJECT_CANCELLED',
            'project.cancelled.play_terminal',
            project.kind,
            emitEvent,
          )
          continue
        }
      }
    }

    // 4. Deadline exceeded
    //   v0.69: 準備・外交の開始・裁定の各 stage にも適用する。期限後は ProjectTaskGenerationSystem が
    //   Task を作らないため、失敗させないと進みも終わりもしない Project が残り続ける。
    //   資金や人材を待つ stage (TREASURY_WAIT_STAGES) は従来どおり期限後も待てる。
    if (
      !TREASURY_WAIT_STAGES.has(project.currentStageKey) &&
      project.deadlineWeek &&
      absoluteWeek > project.deadlineWeek &&
      project.progress < project.targetProgress
    ) {
      ws.projects[project.id] = { ...project, status: 'failed', terminalReason: 'deadline_expired' }
      emitProjectEvent(
        ws,
        project.owner,
        'PROJECT_FAILED',
        'project.failed.deadline',
        project.kind,
        emitEvent,
      )
      continue
    }

    // 5. Progress reached
    if (project.progress >= project.targetProgress) {
      // v0.69: 効果の費用を払えない・取得対象が失われた Project は、完了ではなく失敗にする
      //   (以前は効果がないまま完了扱いになり、目標の進捗と評判だけが付いていた)。
      const ownerHouseKey =
        project.owner.kind === 'house' ? (project.owner.id as string) : undefined
      const reserved = ownerHouseKey ? (reservedCostByHouse.get(ownerHouseKey) ?? 0) : 0
      const blocker = getProjectCompletionBlocker(ws, config, project, reserved)
      if (blocker) {
        ws.projects[project.id] = { ...project, status: 'failed', terminalReason: blocker }
        emitProjectEvent(
          ws,
          project.owner,
          'PROJECT_FAILED',
          blocker === 'budget_exhausted'
            ? 'project.failed.budget'
            : 'project.failed.target_unavailable',
          project.kind,
          emitEvent,
        )
        continue
      }
      if (ownerHouseKey) {
        reservedCostByHouse.set(ownerHouseKey, reserved + getProjectCompletionCost(config, project))
      }
      ws.projects[project.id] = { ...project, status: 'completed', terminalReason: 'completed' }
      emitProjectEvent(
        ws,
        project.owner,
        'PROJECT_COMPLETED',
        'project.completed',
        project.kind,
        emitEvent,
      )
      // v0.60: 建設・取得系 5 種は「誰が建てたか」を Chronicle に残す (development)。
      if (FUNDING_BUILD_KINDS.has(project.kind)) {
        emitProjectBuilt(ws, project, emitEvent)
      }
      continue
    }
  }

  return {
    ...ctx,
    state: ws,
    events: [...ctx.events, ...newEvents],
    nextEventIndex,
  }
}

function isOwnerActive(ws: WorldState, owner: DecisionSubjectRef): boolean {
  if (owner.kind === 'polity') {
    return ws.polities[owner.id]?.active === true
  }
  if (owner.kind === 'house') {
    const house = ws.houses[owner.id]
    return house !== undefined && house.active
  }
  if (owner.kind === 'person') {
    const person = ws.persons[owner.id]
    return person !== undefined && person.alive
  }
  return false
}

// v0.60: 建設・取得系 (budget 持ち 5 種)。完成時に建造 Chronicle を残す対象。
const FUNDING_BUILD_KINDS: ReadonlySet<string> = new Set([
  'develop_holding',
  'develop_real_estate',
  'acquire_real_estate',
  'upgrade_owned_real_estate',
  'handle_crisis',
])

// v0.60: 完成した建設・取得 Project の「監督者＋主要出資者による建造」を Chronicle へ投影するための
//   PROJECT_BUILT イベント (development)。majorContributors[0] (累積最大の出資者) を patron として載せる。
//   patron が居なければ supervisor のみの template に切り替える。messageParams は nameKey/raw のみ。
function emitProjectBuilt(
  ws: WorldState,
  project: { owner: DecisionSubjectRef; kind: string; supervisorPersonId: PersonId } & {
    majorContributors?: { subject: DecisionSubjectRef; amount: number }[]
  },
  emitEvent: (input: CreateSimEventInput) => void,
): void {
  const ownerRef = getOwnerNameRefForEmit(ws, project.owner)
  const ownerNameKey = getOwnerNameKey(ws, project.owner)
  const supervisorNameKey = ws.persons[project.supervisorPersonId]?.nameKey ?? ''
  const messageParams: EventMessageParams = {
    owner: nameParam(ownerRef.category, ownerNameKey),
    supervisor: nameParam('person', supervisorNameKey),
    kind: project.kind,
  }
  let messageKey = 'project.built'
  const top = project.majorContributors?.[0]
  if (top) {
    const cRef = getOwnerNameRefForEmit(ws, top.subject)
    messageParams.contributor = nameParam(cRef.category, cRef.nameKey)
    messageKey = 'project.built_with_patron'
  }
  emitEvent({
    type: 'PROJECT_BUILT',
    importance: 'minor',
    messageKey,
    messageParams,
    entityRefs: [entityRef(project.owner.kind, project.owner.id, 'owner', ownerNameKey)],
  })
}

function emitProjectEvent(
  ws: WorldState,
  owner: DecisionSubjectRef,
  type: 'PROJECT_COMPLETED' | 'PROJECT_FAILED' | 'PROJECT_CANCELLED',
  messageKey: string,
  projectKind: string,
  emitEvent: (input: CreateSimEventInput) => void,
): void {
  const ownerNameKey = getOwnerNameKey(ws, owner)
  emitEvent({
    type,
    importance: 'minor',
    messageKey,
    messageParams: {
      owner: nameParam(getOwnerNameRefForEmit(ws, owner).category, ownerNameKey),
      kind: projectKind,
    },
    entityRefs: [entityRef(owner.kind, owner.id, 'owner', ownerNameKey)],
  })
}
