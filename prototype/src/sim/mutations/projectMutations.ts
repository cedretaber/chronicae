import type { WorldState } from '../types/world'
import type { SimulationConfig } from '../config/defaultConfig'
import type { PersonId, ProjectId } from '../types/ids'
import type { Project, ProjectKind, ProjectTerminalReason } from '../types/project'
import type { AimKind } from '../types/goal'
import { decisionSubjectKey } from '../types/goal'
import { getProjectRelatedRefs, resolveSupervisorReplacement } from '../selectors/projectSelectors'
import type { TickContext } from '../tick/context'
import { createSimEvent } from '../tick/context'
import { nameParam, entityRef } from '../types/event'
import { getOwnerNameKey, getOwnerNameRefForEmit } from '../utils/ownerNames'

export function addProjectToIndexMut(ws: WorldState, project: Project): void {
  const ownerKey = decisionSubjectKey(project.owner)
  ws.projectIndex.byOwner[ownerKey] = [...(ws.projectIndex.byOwner[ownerKey] ?? []), project.id]

  if (project.origin.kind === 'aim') {
    const aimKey = project.origin.aimId as string
    ws.projectIndex.byAim[aimKey] = [...(ws.projectIndex.byAim[aimKey] ?? []), project.id]
  }

  if (project.parentProjectId) {
    const parentKey = project.parentProjectId as string
    ws.projectIndex.byParentProject[parentKey] = [
      ...(ws.projectIndex.byParentProject[parentKey] ?? []),
      project.id,
    ]
  }

  const creatorKey = project.creatorPersonId as string
  ws.projectIndex.byCreatorPerson[creatorKey] = [
    ...(ws.projectIndex.byCreatorPerson[creatorKey] ?? []),
    project.id,
  ]

  const supervisorKey = project.supervisorPersonId as string
  ws.projectIndex.bySupervisorPerson[supervisorKey] = [
    ...(ws.projectIndex.bySupervisorPerson[supervisorKey] ?? []),
    project.id,
  ]

  for (const ref of getProjectRelatedRefs(project)) {
    if (!('id' in ref)) continue
    const refKey = `${ref.kind}:${ref.id}`
    ws.projectIndex.byRelatedEntity[refKey] = [
      ...(ws.projectIndex.byRelatedEntity[refKey] ?? []),
      project.id,
    ]
  }
}

export function removeProjectFromIndexMut(ws: WorldState, project: Project): void {
  const pid = project.id

  const ownerKey = decisionSubjectKey(project.owner)
  const ownerIds = ws.projectIndex.byOwner[ownerKey]
  if (ownerIds) {
    const filtered = ownerIds.filter((id) => (id as string) !== (pid as string))
    if (filtered.length > 0) {
      ws.projectIndex.byOwner[ownerKey] = filtered
    } else {
      delete ws.projectIndex.byOwner[ownerKey]
    }
  }

  if (project.origin.kind === 'aim') {
    const aimKey = project.origin.aimId as string
    const aimIds = ws.projectIndex.byAim[aimKey]
    if (aimIds) {
      const filtered = aimIds.filter((id) => (id as string) !== (pid as string))
      if (filtered.length > 0) {
        ws.projectIndex.byAim[aimKey] = filtered
      } else {
        delete ws.projectIndex.byAim[aimKey]
      }
    }
  }

  if (project.parentProjectId) {
    const parentKey = project.parentProjectId as string
    const parentIds = ws.projectIndex.byParentProject[parentKey]
    if (parentIds) {
      const filtered = parentIds.filter((id) => (id as string) !== (pid as string))
      if (filtered.length > 0) {
        ws.projectIndex.byParentProject[parentKey] = filtered
      } else {
        delete ws.projectIndex.byParentProject[parentKey]
      }
    }
  }

  const creatorKey = project.creatorPersonId as string
  const creatorIds = ws.projectIndex.byCreatorPerson[creatorKey]
  if (creatorIds) {
    const filtered = creatorIds.filter((id) => (id as string) !== (pid as string))
    if (filtered.length > 0) {
      ws.projectIndex.byCreatorPerson[creatorKey] = filtered
    } else {
      delete ws.projectIndex.byCreatorPerson[creatorKey]
    }
  }

  const supervisorKey = project.supervisorPersonId as string
  const supervisorIds = ws.projectIndex.bySupervisorPerson[supervisorKey]
  if (supervisorIds) {
    const filtered = supervisorIds.filter((id) => (id as string) !== (pid as string))
    if (filtered.length > 0) {
      ws.projectIndex.bySupervisorPerson[supervisorKey] = filtered
    } else {
      delete ws.projectIndex.bySupervisorPerson[supervisorKey]
    }
  }

  for (const ref of getProjectRelatedRefs(project)) {
    if (!('id' in ref)) continue
    const refKey = `${ref.kind}:${ref.id}`
    const refIds = ws.projectIndex.byRelatedEntity[refKey]
    if (refIds) {
      const filtered = refIds.filter((id) => (id as string) !== (pid as string))
      if (filtered.length > 0) {
        ws.projectIndex.byRelatedEntity[refKey] = filtered
      } else {
        delete ws.projectIndex.byRelatedEntity[refKey]
      }
    }
  }
}

// v0.53 §13.3/§13.4: 義務 entity が legalized / cancelled になった際、紐づく active enforce
//   Project が宙に浮く (対象消滅で no-op するだけ)。terminal 化して index から外す。
//   ws.projects / ws.projectIndex の slice は呼び出し側が clone 済みであること。
export function cancelEnforceProjectMut(
  ws: WorldState,
  projectId: ProjectId,
  reason: ProjectTerminalReason,
): void {
  const project = ws.projects[projectId]
  if (!project || project.status !== 'active') return
  removeProjectFromIndexMut(ws, project)
  ws.projects[projectId] = { ...project, status: 'cancelled', terminalReason: reason }
}

export function aimKindToProjectKind(aimKind: AimKind): ProjectKind | undefined {
  switch (aimKind) {
    case 'consolidate_province_holdings':
    case 'seize_weak_remote_holdings':
      return 'acquire_land'
    case 'develop_owned_holding':
      return 'develop_holding'
    case 'acquire_political_right':
      return 'acquire_political_right'
    case 'improve_owned_contract_terms':
    case 'eliminate_overlord_contract':
      return 'improve_contract_terms'
    case 'demand_tax_increase_from_vassal':
    case 'eliminate_vassal_contract':
      return 'demand_tax_increase'
    case 'steer_polity_diplomatic_expansion':
    case 'steer_polity_aggressive_expansion':
    case 'steer_polity_internal_development':
      return 'promote_policy_shift'
    case 'patronize_artist':
      return 'patronize_artist'
    case 'commission_chronicle':
      return 'commission_chronicle'
    // 影響力個人中心化 Phase 1b: 運動
    case 'start_movement_campaign':
      return 'movement_campaign'
    // v0.44 §6.5: improve_ability は直接 Task 生成を廃止し personal_training Project 化
    case 'improve_ability':
      return 'personal_training'
    // v0.47 称号・分封・領邦再編 (§3.5)
    case 'seek_rank_promotion':
      return 'request_rank_promotion'
    case 'request_land_grant':
      return 'request_land_grant'
    case 'establish_cadet_branch':
      return 'request_cadet_branch_title_transfer'
    case 'found_republic_house':
      return 'republic_house_foundation'
    case 'consolidate_owned_polities':
      return 'consolidate_internal_contracts'
    // v0.51 陰謀リファイン
    case 'undermine_rival_influence':
      return 'undermine_influence'
    case 'revoke_rival_right':
      return 'revoke_political_right'
    case 'intervene_cadet_succession':
      return 'replace_house_leader'
    case 'acquire_real_estate_asset':
      return 'acquire_real_estate'
    case 'improve_house_real_estate':
      return 'upgrade_owned_real_estate'
    // v0.53 押領・上納拒否 (enforce は pressure 駆動なので aim mapping を持たない)
    case 'seize_vulnerable_real_estate_income':
      return 'seize_real_estate_income'
    case 'withhold_overlord_tax':
      return 'withhold_land_contract_tax'
    // v0.65 押領・押領対抗 (§2.7)
    case 'seize_holding':
      return 'execute_seizure'
    case 'resist_seizure':
      return 'counter_seizure'
    // v0.67 征服戦争: 標的 Polity への打倒戦争を仕掛ける
    case 'subjugate_polity':
      return 'wage_subjugation'
    default:
      return undefined
  }
}

export function isDiplomaticProjectKind(kind: ProjectKind): boolean {
  return (
    kind === 'acquire_land' ||
    kind === 'sell_land' ||
    kind === 'improve_contract_terms' ||
    kind === 'demand_tax_increase' ||
    kind === 'respond_to_pressure' ||
    // v0.53 Phase 4: LandContractDefault 強制は外交経路。seize 用 enforce_obligation は self-executed のまま。
    kind === 'enforce_land_contract_default' ||
    // v0.67 征服戦争: acquire_land と同型の外交 3 段 (open_diplomatic_play/negotiate を持つ)。
    kind === 'wage_subjugation'
  )
}

export function getProjectDeadlineWeeks(
  config: SimulationConfig,
  kind: ProjectKind,
  targetProgress?: number,
): number {
  if (isDiplomaticProjectKind(kind)) return config.projectDeadlineWeeksDiplomatic
  if (kind === 'personal_training') return config.personalTrainingDeadlineWeeks
  // v0.55 §22: develop 系は kind 別の base deadline を使う (holding / real_estate)。
  if (
    (kind === 'develop_holding' ||
      kind === 'develop_real_estate' ||
      kind === 'upgrade_owned_real_estate') &&
    targetProgress !== undefined
  ) {
    const base =
      kind === 'develop_holding'
        ? config.projectDeadlineWeeksHoldingDevelopment
        : config.projectDeadlineWeeksRealEstateDevelopment
    return Math.ceil(base * (targetProgress / config.projectDefaultTargetProgress))
  }
  return config.projectDeadlineWeeksDevelopment
}

// 死亡した person が supervisor を務める active Project の即時 cascade。
// supervisor 死亡の通常回収は ProjectMaintenanceSystem (4週ごと) だが、tick 順で
// maintenance より後に走る system からの死亡 (例: revolt 鎮圧での指導者処刑 —
// dissolveNegotiatingCommonwealth) は年末 integrity (「active project but supervisor
// is dead」) に先に捕まる。maintenance と同じ規則 (再選定 → 不能なら failed) を
// 死亡サイトで即時に適用する。dissolveFactionsAnchoredToPolity (F8) と同じ
// TickContext パターン。
export function reassignProjectsOfDeadSupervisor(
  ctx: TickContext,
  personId: PersonId,
): TickContext {
  const projectIds = [...(ctx.state.projectIndex.bySupervisorPerson[personId as string] ?? [])]
  if (projectIds.length === 0) return ctx

  let next = ctx
  for (const pid of projectIds.sort()) {
    const project = next.state.projects[pid]
    if (!project || project.status !== 'active') continue
    if ((project.supervisorPersonId as string) !== (personId as string)) continue

    // mut helper を使うため index/projects を clone した state を作る
    const ws: WorldState = {
      ...next.state,
      projects: { ...next.state.projects },
      projectIndex: {
        byOwner: { ...next.state.projectIndex.byOwner },
        byAim: { ...next.state.projectIndex.byAim },
        byParentProject: { ...next.state.projectIndex.byParentProject },
        byCreatorPerson: { ...next.state.projectIndex.byCreatorPerson },
        bySupervisorPerson: { ...next.state.projectIndex.bySupervisorPerson },
        byRelatedEntity: { ...next.state.projectIndex.byRelatedEntity },
      },
    }

    // v0.44 §6.9: personal_training は本人死亡 = project 終了。再選定せず cancelled に倒す
    // (通常死亡は projectMaintenanceSystem の isOwnerActive 経由で cancelled になるが、
    // 処刑 cascade はこの即時経路を通るため、failed 化せず cancelled の分岐を入れる)。
    if (project.kind === 'personal_training') {
      ws.projects[pid] = { ...project, status: 'cancelled', terminalReason: 'owner_inactive' }
      next = { ...next, state: ws }
      continue
    }

    const replacement = resolveSupervisorReplacement(ws, next.config, project)
    if (replacement.kind === 'beneficiary_dead') {
      ws.projects[pid] = { ...project, status: 'cancelled', terminalReason: 'beneficiary_dead' }
      const beneficiaryOwnerNameKey = getOwnerNameKey(ws, project.owner)
      const { event, ctx: ec } = createSimEvent(
        { ...next, state: ws },
        {
          type: 'PROJECT_CANCELLED',
          importance: 'minor',
          messageKey: 'project.cancelled.beneficiary_dead',
          messageParams: {
            owner: nameParam(
              getOwnerNameRefForEmit(ws, project.owner).category,
              beneficiaryOwnerNameKey,
            ),
            kind: project.kind,
          },
          entityRefs: [
            entityRef(project.owner.kind, project.owner.id, 'owner', beneficiaryOwnerNameKey),
          ],
        },
      )
      next = { ...ec, events: [...ec.events, event] }
      continue
    }
    if (replacement.kind === 'replaced') {
      removeProjectFromIndexMut(ws, project)
      const updated = { ...project, supervisorPersonId: replacement.supervisorPersonId }
      ws.projects[pid] = updated
      addProjectToIndexMut(ws, updated)
      next = { ...next, state: ws }
      continue
    }

    ws.projects[pid] = { ...project, status: 'failed', terminalReason: 'no_supervisor' }
    const ownerNameKey = getOwnerNameKey(ws, project.owner)
    const { event, ctx: ec } = createSimEvent(
      { ...next, state: ws },
      {
        type: 'PROJECT_FAILED',
        importance: 'minor',
        messageKey: 'project.failed.no_supervisor',
        messageParams: {
          owner: nameParam(getOwnerNameRefForEmit(ws, project.owner).category, ownerNameKey),
          kind: project.kind,
        },
        entityRefs: [entityRef(project.owner.kind, project.owner.id, 'owner', ownerNameKey)],
      },
    )
    next = { ...ec, events: [...ec.events, event] }
  }
  return next
}
