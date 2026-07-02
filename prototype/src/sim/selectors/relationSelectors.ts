import type { WorldState } from '../types/world'
import type { SimulationConfig } from '../config/defaultConfig'
import type { Person } from '../types/person'
import type { Attitude } from '../types/attitude'
import type { HouseId, PolityId } from '../types/ids'
import { getAttitudeOrDefault } from '../helpers/attitudeHelpers'
import { getPolityLeader, getHouseLeader } from './officeSelectors'

// v0.66 関係性レイヤー (relation-layer-design.md §3):
//   「Polity/House 間の関係」は専用エンティティではなく、当主/指導者個人の attitude から
//   都度導出する。書き込み側は mutations/hostilityMutations.ts。

export type RelationLabel = 'feud' | 'hostile' | 'neutral' | 'friendly'

// ラベルは affection のみから導出する (respect は行動補正専用、§3.2)。
export function relationLabelForAffection(
  config: SimulationConfig,
  affection: number,
): RelationLabel {
  if (affection <= config.relationFeudAffectionThreshold) return 'feud'
  if (affection <= config.relationHostileAffectionThreshold) return 'hostile'
  if (affection >= config.relationFriendlyAffectionThreshold) return 'friendly'
  return 'neutral'
}

// person から見た相手 Polity への実効 attitude。恨みの書き込み先 (house: キー) と対になる
// 統一読み取り口。相手統治家への house: キーを優先し、ownerHouse 不在 (republic 等) なら
// polity: キーに fallback する (§3.1)。
export function getAttitudeTowardPolity(
  state: WorldState,
  person: Person,
  targetPolityId: PolityId,
): Attitude {
  const target = state.polities[targetPolityId]
  if (target?.ownerHouseId) {
    return getAttitudeOrDefault(state, person, { kind: 'house', id: target.ownerHouseId })
  }
  return getAttitudeOrDefault(state, person, { kind: 'polity', id: targetPolityId })
}

// from Polity の指導者から見た to Polity への関係ラベル。指導者不在なら 'neutral'。
// 関係は非対称 (A が憎んでも B は中立) — 表示側も「この国から見た」視点で使うこと。
export function getPolityRelationLabel(
  state: WorldState,
  config: SimulationConfig,
  fromPolityId: PolityId,
  toPolityId: PolityId,
): RelationLabel {
  let leaderId = getPolityLeader(state, fromPolityId)
  // fallback: if no polity leader, use the owner house's leader
  if (!leaderId) {
    const polity = state.polities[fromPolityId]
    if (polity?.ownerHouseId) {
      leaderId = getHouseLeader(state, polity.ownerHouseId)
    }
  }
  const leader = leaderId ? state.persons[leaderId] : undefined
  if (!leader || !leader.alive) return 'neutral'
  return relationLabelForAffection(
    config,
    getAttitudeTowardPolity(state, leader, toPolityId).affection,
  )
}

// from 家当主から見た to 家への関係ラベル。当主不在なら 'neutral'。
export function getHouseRelationLabel(
  state: WorldState,
  config: SimulationConfig,
  fromHouseId: HouseId,
  toHouseId: HouseId,
): RelationLabel {
  const leaderId = getHouseLeader(state, fromHouseId)
  const leader = leaderId ? state.persons[leaderId] : undefined
  if (!leader || !leader.alive) return 'neutral'
  const att = getAttitudeOrDefault(state, leader, { kind: 'house', id: toHouseId })
  return relationLabelForAffection(config, att.affection)
}
