import type { WorldState } from '../types/world'
import type { SimulationConfig } from '../config/defaultConfig'
import type { ClaimId, HouseId, PersonId, PolityId } from '../types/ids'
import type { Polity, PolityRank } from '../types/polity'
import type { RelationTransition } from './hostilityMutations'
import type { RestorationCandidate, SecedableContract } from '../selectors/realmCrisisSelectors'
import { transferLandContractGrantee } from './landContractMutations'
import { createClaimFromLostTerritoryMut } from './claimMutations'
import { recordHostileActMut } from './hostilityMutations'
import { revokeOfficeAssignment, revokeOfficesByHolder } from './officeMutations'
import { removePoliticalRight } from './politicalRightMutations'
import { vacatePersonBailiffPositions } from './provinceOfficeMutations'
import { applyCadetBranchTitleTransferMut } from './titleTransferMutations'

// v0.71 継承危機: 大国から土地ごと離れて独立する処理。イベントの発行は呼び出し側の責務。
//   土地は契約の持ち主を差し替えて渡す (代官は既存の差し替え処理、連隊は regimentMaintenanceSystem が追従)。

export type SecessionResult = {
  state: WorldState
  claimIds: ClaimId[]
  transitions: RelationTransition[]
}

function secede(
  state: WorldState,
  config: SimulationConfig,
  empirePolityId: PolityId,
  polityId: PolityId,
  contracts: readonly SecedableContract[],
): SecessionResult {
  let next = state
  for (const contract of contracts) {
    next = transferLandContractGrantee(next, contract.contractId, polityId)
  }
  const polity = next.polities[polityId]!
  const ws: WorldState = {
    ...next,
    polities: {
      ...next.polities,
      [polityId]: {
        ...polity,
        territorialStatus: 'territorial',
        capitalProvinceId: contracts.some((c) => c.provinceId === polity.capitalProvinceId)
          ? polity.capitalProvinceId
          : contracts[0]!.provinceId,
        independenceProtection: {
          fromPolityId: empirePolityId,
          untilWeek: state.absoluteWeek + config.independenceProtectionWeeks,
        },
      },
    },
    persons: { ...next.persons },
    claims: { ...next.claims },
    claimIndex: {
      byClaimant: { ...next.claimIndex.byClaimant },
      byHolding: { ...next.claimIndex.byHolding },
    },
  }
  const claimIds = contracts.map((contract) =>
    createClaimFromLostTerritoryMut(
      ws,
      config,
      empirePolityId,
      contract.holdingId,
      { kind: 'secession', secededPolityId: polityId },
      config.claimSecessionStrength,
      state.absoluteWeek,
    ),
  )
  const transitions = recordHostileActMut(ws, config, {
    kind: 'secession',
    aggressorPolityId: polityId,
    victimPolityId: empirePolityId,
  })
  return { state: ws, claimIds, transitions }
}

// 独立した君主とその家は、元の国の任命権や連隊の管理権を失う。
function renounceRights(
  state: WorldState,
  empirePolityId: PolityId,
  personId: PersonId,
  houseId?: HouseId,
): WorldState {
  let next = state
  for (const right of Object.values(state.politicalRights)) {
    if (right.polityId !== empirePolityId) continue
    const held =
      right.holder.kind === 'person' ? right.holder.id === personId : right.holder.id === houseId
    if (held) next = removePoliticalRight(next, right.id)
  }
  return next
}

// 称号だけになっていた国が、旧領を取り戻して独立国に戻る。
export function restorePolity(
  state: WorldState,
  config: SimulationConfig,
  empirePolityId: PolityId,
  candidate: RestorationCandidate,
): SecessionResult {
  // 元の国に仕えていた当主は、その官職を離れる。
  let next = state
  for (const officeId of state.officeIndex.byHolderPerson[candidate.leaderId as string] ?? []) {
    const organization = next.officeAssignments[officeId]?.organization
    if (organization?.kind === 'polity' && organization.id === empirePolityId) {
      next = revokeOfficeAssignment(next, officeId)
    }
  }
  next = vacatePersonBailiffPositions(next, candidate.leaderId)
  next = renounceRights(
    next,
    empirePolityId,
    candidate.leaderId,
    state.polities[candidate.polityId]?.ownerHouseId,
  )
  return secede(next, config, empirePolityId, candidate.polityId, candidate.contracts)
}

// 国の名を借りる土地。同じ名の国が並ばないよう、まだ使われていない土地を優先する。
function pickNameHolding(
  state: WorldState,
  contracts: readonly SecedableContract[],
): SecedableContract['holdingId'] {
  const used = new Set(
    Object.values(state.polities).flatMap((p) =>
      p.active && p.nameSource.kind === 'holding' ? [p.nameSource.holdingId] : [],
    ),
  )
  return (contracts.find((c) => !used.has(c.holdingId)) ?? contracts[0]!).holdingId
}

// 後継を争った人物が分家を立て、土地の一部を持って新しい国を建てる。
//   state には nextHouseIndex を入れておくこと (分家の ID 採番に使う)。
export function partitionRealm(
  state: WorldState,
  config: SimulationConfig,
  params: {
    empirePolityId: PolityId
    contenderPersonId: PersonId
    newPolityId: PolityId
    rank: PolityRank
    contracts: readonly SecedableContract[]
  },
): (SecessionResult & { cadetHouseId: HouseId }) | undefined {
  const empire = state.polities[params.empirePolityId]
  const contender = state.persons[params.contenderPersonId]
  const seat = params.contracts[0]
  if (!empire || empire.ownerHouseId === undefined || !contender || !seat) return undefined

  const holdingIds = params.contracts.map((c) => c.holdingId)
  // 国庫は、持ち出す土地の割合だけ分ける。
  const directCount = Object.values(state.holdingTerminalPolityCache).filter(
    (id) => id === empire.id,
  ).length
  const treasury = empire.treasury * (holdingIds.length / Math.max(holdingIds.length, directCount))
  const polity: Polity = {
    id: params.newPolityId,
    nameSource: { kind: 'holding', holdingId: pickNameHolding(state, params.contracts) },
    treasury,
    adminPower: 0,
    legacyPrestige: Math.floor(empire.legacyPrestige * 0.5),
    active: true,
    capitalProvinceId: seat.provinceId,
    ownerHouseId: empire.ownerHouseId,
    rank: params.rank,
    territorialStatus: 'territorial',
    origin: {
      kind: 'realm_partition',
      originalPolityId: empire.id,
      founderPersonId: contender.id,
      week: state.absoluteWeek,
    },
    homelandHoldingIds: holdingIds,
  }
  let next: WorldState = {
    ...state,
    polities: {
      ...state.polities,
      [empire.id]: { ...empire, treasury: empire.treasury - treasury },
      [polity.id]: polity,
    },
    polityIndex: {
      byOwnerHouse: {
        ...state.polityIndex.byOwnerHouse,
        [empire.ownerHouseId]: [
          ...(state.polityIndex.byOwnerHouse[empire.ownerHouseId] ?? []),
          polity.id,
        ],
      },
    },
  }
  next = vacatePersonBailiffPositions(revokeOfficesByHolder(next, contender.id), contender.id)
  next = renounceRights(next, empire.id, contender.id)
  const branch = applyCadetBranchTitleTransferMut(next, {
    petitionerPersonId: contender.id,
    parentHouseId: empire.ownerHouseId,
    targetPolityId: polity.id,
  })
  if (!branch) return undefined
  return {
    ...secede(branch.ws, config, empire.id, polity.id, params.contracts),
    cadetHouseId: branch.cadetHouseId,
  }
}
