import type { SimError } from '../mutations/errors'
import type { WorldState } from '../types/world'
import type { PolityId, ProjectId } from '../types/ids'
import { isLandContractDefaultStale } from '../mutations/landContractDefaultMutations'
import { regimentOwnerSyncTarget } from '../mutations/regimentMutations'
import { getPolityLeader } from '../selectors/officeSelectors'
import { isOrganizationActive } from '../selectors/organizationSelectors'
import { WEEKS_PER_YEAR } from '../utils/timeUtils'

// 国庫・家産の回復や人材を待つ stage は、期限を過ぎても待ち続けてよい (projectMaintenanceSystem と同じ)。
const OPEN_ENDED_STAGES: ReadonlySet<string> = new Set([
  'find_supervisor',
  'secure_budget',
  'raise_funds',
])

// v0.69: 参照や index は正しいのに、進みも終わりもしなくなった entity を検出する。
//   どれも 2026-12-30 の全体調査で見つかった不具合で、従来の検査は素通りしていた。
export function checkLifecycles(state: WorldState, errors: SimError[]): void {
  const err = (message: string): void => {
    errors.push({ code: 'INTEGRITY_VIOLATION', message })
  }

  checkOwnership(state, err)
  checkOffices(state, err)
  checkRevolts(state, err)
  checkObligations(state, err)
  checkOverdueProjects(state, err)
  checkRegimentOwners(state, err)
}

type Report = (message: string) => void

function checkOwnership(state: WorldState, err: Report): void {
  for (const holding of Object.values(state.holdings)) {
    if ((state.landContractIndex.byHolding[holding.id] ?? []).length === 0) {
      err(`Holding ${holding.id} has no LandContract (ownerless land)`)
    }
  }
}

function checkOffices(state: WorldState, err: Report): void {
  for (const office of Object.values(state.officeAssignments)) {
    if (!office.active) continue
    const { organization } = office
    if (!isOrganizationActive(state, organization)) {
      err(`active Office ${office.id} belongs to inactive ${organization.kind} ${organization.id}`)
    }
    if (
      organization.kind === 'house' &&
      state.persons[office.holderPersonId]?.houseId !== organization.id
    ) {
      err(
        `house Office ${office.id} (${office.role}) holder ${office.holderPersonId} is not a member of ${organization.id}`,
      )
    }
  }
  // 世界生成が君主を置くのは王国だけで、ほかの国は最初の週に任命される。
  if (state.currentYear === 1 && state.currentWeekOfYear === 1) return
  for (const polity of Object.values(state.polities)) {
    if (!polity.active) continue
    if (getPolityLeader(state, polity.id) === undefined) {
      err(`active Polity ${polity.id} (${polity.kind}) has no leader`)
    }
  }
}

function checkRevolts(state: WorldState, err: Report): void {
  const engaged = new Set<PolityId>()
  for (const war of Object.values(state.wars)) {
    if (war.status !== 'active') continue
    for (const goal of war.warGoals) {
      if (goal.kind === 'popular_revolt_independence') engaged.add(goal.commonwealthPolityId)
    }
  }
  for (const play of Object.values(state.diplomaticPlays)) {
    if (play.status !== 'active' && play.status !== 'escalated') continue
    if (play.kind === 'revolt_negotiation' && play.initiator.kind === 'polity') {
      engaged.add(play.initiator.id)
    }
  }
  for (const polity of Object.values(state.polities)) {
    if (!polity.active || polity.revoltState?.kind !== 'revolting') continue
    if (!engaged.has(polity.id)) {
      err(`revolting Polity ${polity.id} has neither an active war nor a pending negotiation`)
    }
  }
}

function checkObligations(state: WorldState, err: Report): void {
  const checkLock = (label: string, projectId: ProjectId | undefined): void => {
    if (projectId !== undefined && state.projects[projectId]?.status !== 'active') {
      err(`${label} activeEnforceProjectId ${projectId} is not an active Project`)
    }
  }
  for (const d of Object.values(state.landContractDefaults)) {
    if (d.status !== 'active') continue
    checkLock(`active LandContractDefault ${d.id}`, d.activeEnforceProjectId)
    if (isLandContractDefaultStale(state, d)) {
      err(`active LandContractDefault ${d.id} no longer matches the parties of its contract`)
    }
  }
  for (const s of Object.values(state.realEstateSeizures)) {
    if (s.status !== 'active') continue
    checkLock(`active RealEstateSeizure ${s.id}`, s.activeEnforceProjectId)
  }
}

function checkOverdueProjects(state: WorldState, err: Report): void {
  for (const project of Object.values(state.projects)) {
    if (project.status !== 'active' || project.deadlineWeek === undefined) continue
    if (OPEN_ENDED_STAGES.has(project.currentStageKey)) continue
    if (state.absoluteWeek > project.deadlineWeek + WEEKS_PER_YEAR) {
      err(
        `active Project ${project.id} (${project.kind}/${project.currentStageKey}) is more than a year past its deadline`,
      )
    }
  }
}

function checkRegimentOwners(state: WorldState, err: Report): void {
  for (const regiment of Object.values(state.regiments)) {
    const expected = regimentOwnerSyncTarget(state, regiment)
    if (expected !== undefined) {
      err(
        `${regiment.status} Regiment ${regiment.id} owner ${regiment.owner.id} does not hold its home (terminal ${expected})`,
      )
    }
  }
}
