import type { WorldState } from '../types/world'
import type { HoldingId, LandContractId, PolityId } from '../types/ids'
import type { SeizureProcess } from '../types/seizureProcess'
import { getHoldingLandContractChain } from './landContractSelectors'
import { getPolityTerritorialStatus } from '../types/polity'
import { politiesShareOwnerHouse } from './polityRelations'
import {
  planLandContractTransfer,
  type LandContractTransferPlan,
} from '../mutations/landContractMutations'

export type SeizureTransferInput = {
  holdingId: HoldingId
  aggressorPolityId: PolityId
  defenderPolityId: PolityId
}

// 押領の土地移転プラン。
//   direct         : 既存の移転規則 (planLandContractTransfer) でそのまま移せる
//   truncate_chain : 押領側の格が既存の階層に収まらないため、押領側と同格以下の最上位契約 (contractId)
//                    より下をすべて取り除き、その契約の持ち主を押領側にする。
//                    押領側が既に宗主なら「家臣の土地の召し上げ」になる。
export type SeizureTransferPlan =
  | { kind: 'direct'; plan: Exclude<LandContractTransferPlan, { kind: 'noop' }> }
  | { kind: 'truncate_chain'; contractId: LandContractId; removedContractIds: LandContractId[] }

// v0.68: 押領で土地を移せるかの「単一の真実」。標的選び・Project 作成・開戦判定・成立処理が共有する。
// 移転不可なら undefined。
export function planSeizureTransfer(
  state: WorldState,
  input: SeizureTransferInput,
): SeizureTransferPlan | undefined {
  const { holdingId, aggressorPolityId, defenderPolityId } = input
  if (aggressorPolityId === defenderPolityId) return undefined
  // 係争中に第三者へ渡った土地を、元の防御側から奪うことはできない。
  if (state.holdingTerminalPolityCache[holdingId] !== defenderPolityId) return undefined
  const aggressor = state.polities[aggressorPolityId]
  const defender = state.polities[defenderPolityId]
  if (!aggressor?.active || !defender) return undefined
  // 称号だけの国は土地契約を持てない (渡しても直後に取り除かれ、土地が無主になる)。
  if (getPolityTerritorialStatus(aggressor) === 'titular') return undefined
  // 反乱戦争の最中に占拠地の契約を動かすと、反乱側の決着処理が壊れる。
  if (aggressor.revoltState?.kind === 'revolting' || defender.revoltState?.kind === 'revolting') {
    return undefined
  }
  // 相続や征服で同じ家の国になったら奪う理由がない。
  if (politiesShareOwnerHouse(state, aggressorPolityId, defenderPolityId)) return undefined

  const direct = planLandContractTransfer(state, {
    holdingId,
    fromPolityId: defenderPolityId,
    toPolityId: aggressorPolityId,
  })
  if (direct.ok) {
    return direct.value.kind === 'noop' ? undefined : { kind: 'direct', plan: direct.value }
  }

  // chain は root → terminal 順で rank が単調増加する。最初の「同格以下」より上は必ず押領側より格上なので、
  // そこを差し替えても grantor.rank < grantee.rank は保たれる。
  const chain = getHoldingLandContractChain(state, holdingId)
  const topIdx = chain.findIndex((c) => {
    const grantee = state.polities[c.granteePolityId]
    return grantee !== undefined && grantee.rank >= aggressor.rank
  })
  const top = chain[topIdx]
  if (!top) return undefined
  return {
    kind: 'truncate_chain',
    contractId: top.id,
    removedContractIds: chain.slice(topIdx + 1).map((c) => c.id),
  }
}

// 押領で土地の権利を失う polity (防御側が先頭、以下は契約の上位から)。
// 押領側と同じ家の領主は「奪われた」扱いにしない。
export function getSeizureDisplacedPolityIds(
  state: WorldState,
  plan: SeizureTransferPlan,
  input: SeizureTransferInput,
): PolityId[] {
  const result: PolityId[] = [input.defenderPolityId]
  if (plan.kind === 'direct') return result
  for (const contractId of [plan.contractId, ...plan.removedContractIds]) {
    const polityId = state.landContracts[contractId]?.granteePolityId
    if (!polityId || polityId === input.aggressorPolityId || result.includes(polityId)) continue
    if (politiesShareOwnerHouse(state, polityId, input.aggressorPolityId)) continue
    result.push(polityId)
  }
  return result
}

// 係争中の押領に、決着をつける外交劇か戦争がまだ残っているか。
export function isSeizureContestOngoing(state: WorldState, process: SeizureProcess): boolean {
  const play = process.contestingPlayId
    ? state.diplomaticPlays[process.contestingPlayId]
    : undefined
  if (play && (play.status === 'active' || play.status === 'escalated')) return true
  return Object.values(state.wars).some(
    (war) =>
      war?.status === 'active' &&
      war.warGoals.some((g) => g.kind === 'resolve_seizure' && g.seizureProcessId === process.id),
  )
}
