import type { WorldState } from '../types/world'
import type { PolityId } from '../types/ids'
import type { Holding } from '../types/landContract'
import { canTransferLandContract } from '../mutations/landContractMutations'
import { isProtectedFromPolity, politiesShareOwnerHouse } from './polityRelations'

// v0.69: 外交で土地を請求できる相手なら、その国を返す。目標の候補選びと Project の対象選びが共有し、
//   外交劇の開始条件 (diplomaticPlayCreation) を最初から満たさない土地を狙わせない。
export function getClaimableHoldingOwner(
  state: WorldState,
  claimantPolityId: PolityId,
  holding: Holding,
): PolityId | undefined {
  // land_claim grace 中の holding は対象外 (churn 抑制)
  if (
    holding.landClaimProtectedUntilWeek !== undefined &&
    state.absoluteWeek < holding.landClaimProtectedUntilWeek
  ) {
    return undefined
  }
  const ownerPolityId = state.holdingTerminalPolityCache[holding.id]
  if (!ownerPolityId || ownerPolityId === claimantPolityId) return undefined
  const claimant = state.polities[claimantPolityId]
  const owner = state.polities[ownerPolityId]
  if (!claimant?.active || !owner?.active) return undefined
  // 共和国は土地請求の当事者になれない
  if (claimant.ownerHouseId === undefined || owner.ownerHouseId === undefined) return undefined
  if (politiesShareOwnerHouse(state, claimantPolityId, ownerPolityId)) return undefined
  if (isProtectedFromPolity(state, ownerPolityId, claimantPolityId)) return undefined
  if (!canTransferLandContract(state, holding.id, ownerPolityId, claimantPolityId)) return undefined
  return ownerPolityId
}
