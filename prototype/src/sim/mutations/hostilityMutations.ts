import { politiesShareOwnerHouse } from '../selectors/polityRelations'
import type { WorldState } from '../types/world'
import type { SimulationConfig } from '../config/defaultConfig'
import type { HouseId, PersonId, PolityId } from '../types/ids'
import type { HostileActKind } from '../types/hostileAct'
import type { AttitudeKey } from '../types/attitude'
import { adjustAttitude, houseAttitudeKey, polityAttitudeKey } from '../helpers/attitudeHelpers'
import { getHouseLeader, getPolityLeader } from '../selectors/officeSelectors'
import { relationLabelForAffection, type RelationLabel } from '../selectors/relationSelectors'

// v0.66 関係性レイヤー (relation-layer-design.md §1): 国家間の敵対行為を当事者の attitude に
// 書き込む唯一の入口。デルタは config.hostileActAttitudeDeltas に集約。
// イベント emit は呼び出し側 system の責務 — 返り値の RelationTransition[] を使って emit する。

export type RelationTransition = {
  fromHouseId: HouseId // 感情を抱く側 (被害側統治家)
  toHouseId: HouseId // 対象 (加害側統治家)
  newLabel: 'hostile' | 'feud' // 悪化方向の跨ぎのみ
}

export type HostileActInput = {
  kind: HostileActKind
  aggressorPolityId: PolityId
  victimPolityId: PolityId
}

const LABEL_SEVERITY: Record<RelationLabel, number> = {
  friendly: 0,
  neutral: 0,
  hostile: 1,
  feud: 2,
}

// 生存成員に delta を加算する。ws.persons は caller が clone 済みの draft。
function applyDeltaToPersons(
  ws: WorldState,
  personIds: PersonId[],
  key: AttitudeKey,
  delta: { affection: number; respect: number },
): void {
  for (const pid of personIds) {
    const person = ws.persons[pid]
    if (!person || !person.alive) continue
    ws.persons[pid] = { ...person, attitudes: adjustAttitude(person.attitudes, key, delta) }
  }
}

function livingHouseMembers(ws: WorldState, houseId: HouseId): PersonId[] {
  const house = ws.houses[houseId]
  if (!house) return []
  return house.memberIds.filter((pid) => ws.persons[pid]?.alive)
}

// 書き込み側 (writer) を解決する: 統治家があれば家成員全員 / 無ければ指導者個人のみ (design §1.2)
function resolveWriters(ws: WorldState, polityId: PolityId): PersonId[] {
  const polity = ws.polities[polityId]
  if (!polity) return []
  if (polity.ownerHouseId) return livingHouseMembers(ws, polity.ownerHouseId)
  const leaderId = getPolityLeader(ws, polityId)
  return leaderId && ws.persons[leaderId]?.alive ? [leaderId] : []
}

// 書き込み先キーを解決する: 統治家があれば house: キー / 無ければ polity: キー
// (getAttitudeTowardPolity の読み取り fallback と一致させる。Polity は指導者交代を跨いで
// 存続するため、republic 等の恨みは指導者個人ではなく Polity に紐付ける — design §1.2)
function resolveTargetKey(ws: WorldState, polityId: PolityId): AttitudeKey | undefined {
  const polity = ws.polities[polityId]
  if (!polity) return undefined
  if (polity.ownerHouseId) return houseAttitudeKey(polity.ownerHouseId)
  return polityAttitudeKey(polityId)
}

export function recordHostileActMut(
  ws: WorldState,
  config: SimulationConfig,
  input: HostileActInput,
): RelationTransition[] {
  const delta = config.hostileActAttitudeDeltas[input.kind]
  const aggressorPolity = ws.polities[input.aggressorPolityId]
  const victimPolity = ws.polities[input.victimPolityId]
  if (!aggressorPolity || !victimPolity) return []

  // 自分の家を恨むことはない (係争中に両国が同家になった場合など)。
  if (politiesShareOwnerHouse(ws, input.aggressorPolityId, input.victimPolityId)) return []

  const victimWriters = resolveWriters(ws, input.victimPolityId)
  const keyTowardAggressor = resolveTargetKey(ws, input.aggressorPolityId)
  if (victimWriters.length === 0 || !keyTowardAggressor) return []

  // transition 判定用: 被害家当主の before ラベル (両側に統治家があるときのみ、design §1)
  const victimHouseId = victimPolity.ownerHouseId
  const aggressorHouseId = aggressorPolity.ownerHouseId
  const victimLeaderId = victimHouseId ? getHouseLeader(ws, victimHouseId) : undefined
  const beforeAffection =
    victimLeaderId !== undefined
      ? (ws.persons[victimLeaderId]?.attitudes[keyTowardAggressor]?.affection ?? 0)
      : undefined

  applyDeltaToPersons(ws, victimWriters, keyTowardAggressor, {
    affection: delta.victimAffection,
    respect: delta.victimRespect,
  })

  // 双方向書き込みは aggressorRespect が非 0 の act のみ (恨みは基本一方向)
  if (delta.aggressorRespect !== 0) {
    const aggressorWriters = resolveWriters(ws, input.aggressorPolityId)
    const keyTowardVictim = resolveTargetKey(ws, input.victimPolityId)
    if (aggressorWriters.length > 0 && keyTowardVictim) {
      applyDeltaToPersons(ws, aggressorWriters, keyTowardVictim, {
        affection: 0,
        respect: delta.aggressorRespect,
      })
    }
  }

  if (!victimHouseId || !aggressorHouseId || victimLeaderId === undefined) return []
  const afterAffection = ws.persons[victimLeaderId]?.attitudes[keyTowardAggressor]?.affection ?? 0
  const beforeLabel = relationLabelForAffection(config, beforeAffection ?? 0)
  const afterLabel = relationLabelForAffection(config, afterAffection)
  if (LABEL_SEVERITY[afterLabel] <= LABEL_SEVERITY[beforeLabel]) return []
  if (afterLabel !== 'hostile' && afterLabel !== 'feud') return []
  return [{ fromHouseId: victimHouseId, toHouseId: aggressorHouseId, newLabel: afterLabel }]
}
