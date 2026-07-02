import type { WorldState } from '../types/world'
import type { HouseId, PersonId, PolityId } from '../types/ids'
import type { SimResult } from './result'
import { ok, err } from './result'
import { reassignPolityOwnershipMut } from './polityMutations'
import { createOfficeAssignment, revokeOfficesByOrganization } from './officeMutations'
import { getHouseLeader } from '../selectors/officeSelectors'

// v0.67 征服戦争 (subjugation-war-design.md §5): Polity 奪取の一次操作。
//   勝者統治家を敗者 Polity の ownerHouseId に据え、polity:leader Office を勝者家当主に
//   差し替える (titleTransferMutations の分家 title 移譲と同一パターン)。
//   LandContract は一切触らない — province 所有・官職候補プール・integrity は
//   ownerHouseId の変更だけで自動整合する (design §5)。
//   NOTE: 呼び出し側は recordHostileAct(polity_captured) を「この関数の前」に呼ぶこと
//   (victim writer 解決が旧 ownerHouseId に依存するため)。
export function applyPolityCapture(
  state: WorldState,
  input: { targetPolityId: PolityId; winnerPolityId: PolityId },
): SimResult<{
  state: WorldState
  newOwnerHouseId: HouseId
  oldOwnerHouseId: HouseId
  newLeaderPersonId: PersonId
}> {
  const target = state.polities[input.targetPolityId]
  if (!target || !target.active) {
    return err({
      code: 'POLITY_NOT_FOUND',
      message: `applyPolityCapture: target polity ${input.targetPolityId} is missing or inactive`,
    })
  }
  const winner = state.polities[input.winnerPolityId]
  if (!winner || !winner.active) {
    return err({
      code: 'POLITY_NOT_FOUND',
      message: `applyPolityCapture: winner polity ${input.winnerPolityId} is missing or inactive`,
    })
  }
  const oldOwnerHouseId = target.ownerHouseId
  const newOwnerHouseId = winner.ownerHouseId
  if (oldOwnerHouseId === undefined || newOwnerHouseId === undefined) {
    return err({
      code: 'INVALID_INPUTS',
      message: `applyPolityCapture: commonwealth cannot capture or be captured (target=${input.targetPolityId}, winner=${input.winnerPolityId})`,
    })
  }
  if (oldOwnerHouseId === newOwnerHouseId) {
    return err({
      code: 'INVALID_INPUTS',
      message: `applyPolityCapture: target and winner share ownerHouse ${newOwnerHouseId}`,
    })
  }
  const newLeaderPersonId = getHouseLeader(state, newOwnerHouseId)
  if (newLeaderPersonId === undefined || !state.persons[newLeaderPersonId]?.alive) {
    return err({
      code: 'INVALID_INPUTS',
      message: `applyPolityCapture: winner house ${newOwnerHouseId} has no living leader`,
    })
  }

  let next = reassignPolityOwnershipMut(state, input.targetPolityId, newOwnerHouseId)
  next = revokeOfficesByOrganization(next, { kind: 'polity', id: input.targetPolityId }, 'leader')
  next = createOfficeAssignment(
    next,
    { kind: 'polity', id: input.targetPolityId },
    'leader',
    newLeaderPersonId,
  )
  return ok({ state: next, newOwnerHouseId, oldOwnerHouseId, newLeaderPersonId })
}
