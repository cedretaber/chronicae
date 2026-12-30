// v0.36: Regiment entity の生成・index 管理・mutation helper。warMutations の add/remove + 空配列 delete purge に倣う。

import type { WorldState } from '../types/world'
import type { Regiment, RegimentSourceKind, RegimentTroopKind } from '../types/regiment'
import type { RegimentBarracks } from '../types/regimentBarracks'
import type { RegimentId, PolityId, HoldingId, WarId } from '../types/ids'
import type { OrganizationRef } from '../types/office'
import type { PopType } from '../types/popGroup'
import type { WarSideKey } from '../types/war'
import { createRegimentId, createRegimentBarracksId } from '../types/ids'
import { organizationKey } from '../selectors/organizationSelectors'
import { removeRightsByTargetMut } from './politicalRightMutations'
import { unbindPopsFromEmployerMut } from './popMutations'

// --- index ---

function addRegimentToIndexMut(ws: WorldState, regiment: Regiment): void {
  const ownerKey = organizationKey(regiment.owner)
  ws.regimentIndex.byOwner[ownerKey] = [...(ws.regimentIndex.byOwner[ownerKey] ?? []), regiment.id]
}

// --- creation ---

export type CreateRegimentWithBarracksInput = {
  owner: OrganizationRef
  sourceKind: RegimentSourceKind
  troopKind: RegimentTroopKind
  holdingId: HoldingId
  requiredByPopType: Partial<Record<PopType, number>>
  strength: number
  organization: number
  morale: number
  maxStrength: number
  basePower: number
  baselineOrganization: number
  maxOrganization: number
  baselineMorale: number
  maxMorale: number
  createdWeek: number
  disbandAfterWar?: boolean
}

export function createRegimentWithBarracksMut(
  ws: WorldState,
  input: CreateRegimentWithBarracksInput,
): { regiment: Regiment; barracks: RegimentBarracks } {
  const barracksId = createRegimentBarracksId(ws.nextRegimentBarracksId)
  const regimentId = createRegimentId(ws.nextRegimentId)

  const barracks: RegimentBarracks = {
    id: barracksId,
    holdingId: input.holdingId,
    regimentId,
    requiredByPopType: input.requiredByPopType,
    status: 'active',
    unpaidCount: 0,
    lastPayrollFulfillment: 1,
    createdWeek: input.createdWeek,
  }

  const regiment: Regiment = {
    id: regimentId,
    owner: input.owner,
    status: 'active',
    sourceKind: input.sourceKind,
    troopKind: input.troopKind,
    barracksId,
    strength: input.strength,
    organization: input.organization,
    morale: input.morale,
    maxStrength: input.maxStrength,
    basePower: input.basePower,
    baselineOrganization: input.baselineOrganization,
    maxOrganization: input.maxOrganization,
    baselineMorale: input.baselineMorale,
    maxMorale: input.maxMorale,
    createdWeek: input.createdWeek,
    ...(input.disbandAfterWar === true ? { disbandAfterWar: true } : {}),
  }

  ws.regimentBarracks[barracksId] = barracks
  ws.regimentBarracksIndex.byHolding[input.holdingId] = [
    ...(ws.regimentBarracksIndex.byHolding[input.holdingId] ?? []),
    barracksId,
  ]
  ws.regimentBarracksIndex.byRegiment[regimentId] = barracksId
  ws.nextRegimentBarracksId++

  ws.regiments[regimentId] = regiment
  ws.nextRegimentId++
  addRegimentToIndexMut(ws, regiment)

  return { regiment, barracks }
}

export function getRegimentHoldingId(ws: WorldState, regiment: Regiment): HoldingId | undefined {
  const barracks = ws.regimentBarracks[regiment.barracksId]
  if (!barracks) return undefined
  return barracks.holdingId
}

// --- update ---

export function updateRegimentMut(
  ws: WorldState,
  regimentId: RegimentId,
  patch: Partial<Regiment>,
): void {
  const r = ws.regiments[regimentId]
  if (!r) return
  ws.regiments[regimentId] = { ...r, ...patch }
}

// --- mobilize / demobilize ---

export function mobilizeRegimentMut(
  ws: WorldState,
  regimentId: RegimentId,
  warId: WarId,
  side: WarSideKey,
  mobilizedByPolityId: PolityId,
  week: number,
): void {
  const r = ws.regiments[regimentId]
  if (!r) return
  ws.regiments[regimentId] = {
    ...r,
    currentWarId: warId,
    currentSide: side,
    mobilizedByPolityId,
    lastMobilizedWeek: week,
  }
  const arr = ws.regimentIndex.byWar[warId] ?? []
  if (!arr.some((x) => (x as string) === (regimentId as string))) {
    ws.regimentIndex.byWar[warId] = [...arr, regimentId]
  }
}

// v0.36 §9.1-9.3: 当該 War / side の各 polity participant が owner である active かつ未動員
//   (currentWarId === undefined) の Regiment を、この War / side に mobilize する composite helper。
//   WarManeuverSystem の per-war prologue から呼ぶ。idempotent (既動員はスキップ)。rng は消費しない。
//   house participant は worldgen で Regiment 非生成のため skip (power は §10.4(a) の旧 power fallback に委ねる)。
export function mobilizeRegimentsForWar(
  ws: WorldState,
  warId: WarId,
  side: WarSideKey,
  week: number,
): void {
  const war = ws.wars[warId]
  if (!war) return
  const sideObj = side === 'attacker' ? war.attacker : war.defender
  for (const p of sideObj.participants) {
    if (p.actor.kind !== 'polity') continue
    const polityId = p.actor.id
    const ids = ws.regimentIndex.byOwner[organizationKey(p.actor)] ?? []
    for (const rid of ids) {
      const r = ws.regiments[rid]
      if (!r || r.status !== 'active' || r.currentWarId !== undefined) continue
      mobilizeRegimentMut(ws, rid, warId, side, polityId, week)
    }
  }
}

export function demobilizeRegimentMut(ws: WorldState, regimentId: RegimentId): void {
  const r = ws.regiments[regimentId]
  if (!r) return

  if (r.currentWarId !== undefined) {
    const ids = ws.regimentIndex.byWar[r.currentWarId]
    if (!ids) {
      /* nothing */
    } else {
      const filtered = ids.filter((id) => (id as string) !== (regimentId as string))
      if (filtered.length > 0) {
        ws.regimentIndex.byWar[r.currentWarId] = filtered
      } else {
        delete ws.regimentIndex.byWar[r.currentWarId]
      }
    }
  }

  const next: Regiment = { ...r }
  delete next.currentWarId
  delete next.currentSide
  delete next.mobilizedByPolityId
  ws.regiments[regimentId] = next
}

// --- owner reassign ---

export function reassignRegimentOwnerMut(
  ws: WorldState,
  regimentId: RegimentId,
  newOwner: OrganizationRef,
): void {
  const r = ws.regiments[regimentId]
  if (!r) return

  const oldOwnerKey = organizationKey(r.owner)
  const ids = ws.regimentIndex.byOwner[oldOwnerKey]
  if (!ids) {
    /* nothing */
  } else {
    const filtered = ids.filter((id) => (id as string) !== (regimentId as string))
    if (filtered.length > 0) {
      ws.regimentIndex.byOwner[oldOwnerKey] = filtered
    } else {
      delete ws.regimentIndex.byOwner[oldOwnerKey]
    }
  }

  ws.regiments[regimentId] = { ...r, owner: newOwner }

  const newOwnerKey = organizationKey(newOwner)
  ws.regimentIndex.byOwner[newOwnerKey] = [
    ...(ws.regimentIndex.byOwner[newOwnerKey] ?? []),
    regimentId,
  ]
}

// --- owner ⇄ home holding terminal Polity 同期 (§14.6) ---
//
// Regiment の owner を home holding の terminal Polity に一致させる「付け替え／disband 判定」の
// 単一の真実 (single source of truth)。呼び出し元は 2 つ:
//   - regimentMaintenanceSystem: lazy・全連隊 (解散済みを除く) を毎週走査 (land transfer / 滅亡 に追従)。
//   - diplomaticPlayRevolt (奪取): eager・当該 holding のみを開戦前に即同期
//     (maintenance は warManeuver の後に走り即開戦の叛乱に間に合わないため)。
// 付け替えルール (条件・disbandAfterWar 分岐) を変えるときは本ヘルパーだけを直せば両経路に効く。
// reassignRegimentOwnerMut を呼ぶのは本ファイル内のここ 1 箇所だけに保つこと (二重化防止)。

// owner が home terminal と乖離していれば同期先 PolityId を返す。同期不要なら undefined。
// state を変更しない純粋判定 (lazy-clone gate / eager 適用前の事前判定に使う)。
export function regimentOwnerSyncTarget(ws: WorldState, regiment: Regiment): PolityId | undefined {
  // v0.69: 壊滅した連隊も対象にする。再編成は owner と terminal の一致が条件なので、旧所有国のまま
  //   残すと守備隊が二度と戻らない。
  if (regiment.status === 'disbanded') return undefined
  const holdingId = getRegimentHoldingId(ws, regiment)
  if (holdingId === undefined) return undefined
  const terminal = ws.holdingTerminalPolityCache[holdingId]
  if (terminal === undefined) return undefined
  if (regiment.owner.kind !== 'polity' || regiment.owner.id === terminal) return undefined
  return terminal
}

// owner を home terminal Polity へ同期する。disbandAfterWar の臨時連隊 (local_levy) は
// 再割当でなく disband (奪取済 holding の旧叛乱 levy が居座らないように)。
// 戻り値は実際に行った処理 (呼び出し元が後続処理の要否を判断できるように返す)。
export function syncRegimentOwnerToHomeTerminalMut(
  ws: WorldState,
  regimentId: RegimentId,
): 'reassigned' | 'disbanded' | 'noop' {
  const r = ws.regiments[regimentId]
  if (!r) return 'noop'
  const terminal = regimentOwnerSyncTarget(ws, r)
  if (terminal === undefined) return 'noop'
  if (r.disbandAfterWar === true) {
    disbandRegimentMut(ws, regimentId)
    return 'disbanded'
  }
  reassignRegimentOwnerMut(ws, regimentId, { kind: 'polity', id: terminal })
  return 'reassigned'
}

// --- disband / destroy ---

export function disbandRegimentMut(ws: WorldState, regimentId: RegimentId): void {
  const r = ws.regiments[regimentId]
  if (!r) return

  if (r.currentWarId !== undefined) {
    const ids = ws.regimentIndex.byWar[r.currentWarId]
    if (!ids) {
      /* nothing */
    } else {
      const filtered = ids.filter((id) => (id as string) !== (regimentId as string))
      if (filtered.length > 0) {
        ws.regimentIndex.byWar[r.currentWarId] = filtered
      } else {
        delete ws.regimentIndex.byWar[r.currentWarId]
      }
    }
  }

  // v0.64: barracks cascade — inactive 化 + POP unbind
  const barracks = ws.regimentBarracks[r.barracksId]
  if (barracks && barracks.status === 'active') {
    ws.regimentBarracks[r.barracksId] = {
      ...barracks,
      status: 'inactive',
      inactiveWeek: ws.absoluteWeek,
    }
    unbindPopsFromEmployerMut(ws, barracks.holdingId, { kind: 'barracks', id: r.barracksId })
  }

  const next: Regiment = { ...r, status: 'disbanded' }
  delete next.currentWarId
  delete next.currentSide
  delete next.mobilizedByPolityId
  delete next.destroyedWeek
  ws.regiments[regimentId] = next

  removeRightsByTargetMut(ws, { kind: 'regiment', regimentId })
}

export function destroyRegimentMut(ws: WorldState, regimentId: RegimentId, week: number): void {
  const r = ws.regiments[regimentId]
  if (!r) return

  if (r.currentWarId !== undefined) {
    const ids = ws.regimentIndex.byWar[r.currentWarId]
    if (!ids) {
      /* nothing */
    } else {
      const filtered = ids.filter((id) => (id as string) !== (regimentId as string))
      if (filtered.length > 0) {
        ws.regimentIndex.byWar[r.currentWarId] = filtered
      } else {
        delete ws.regimentIndex.byWar[r.currentWarId]
      }
    }
  }

  // v0.36 補充・再編成: destroyedWeek を記録し RegimentReinforcementSystem の reform 遅延判定に使う。
  const next: Regiment = { ...r, status: 'destroyed', destroyedWeek: week }
  delete next.currentWarId
  delete next.currentSide
  delete next.mobilizedByPolityId
  ws.regiments[regimentId] = next
}

// v0.36 補充・再編成: destroyed Regiment を active に戻す。本拠地・owner が健在で reform 遅延を
//   満たした場合に RegimentReinforcementSystem から呼ぶ。byOwner/byHomeHolding には destroy 後も
//   残っているため index 操作は不要 (byWar には居ない)。strength/organization/morale を初期値に
//   リセットし、destroyedWeek を消去して lastReinforcedWeek を更新する。
export function reformRegimentMut(
  ws: WorldState,
  regimentId: RegimentId,
  values: { strength: number; organization: number; morale: number },
  week: number,
): void {
  const r = ws.regiments[regimentId]
  if (!r) return
  if (r.status !== 'destroyed') return

  const next: Regiment = {
    ...r,
    status: 'active',
    strength: values.strength,
    organization: values.organization,
    morale: values.morale,
    lastReinforcedWeek: week,
  }
  delete next.destroyedWeek
  ws.regiments[regimentId] = next
}
