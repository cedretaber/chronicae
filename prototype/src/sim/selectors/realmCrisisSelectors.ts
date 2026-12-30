import type { WorldState } from '../types/world'
import type { SimulationConfig } from '../config/defaultConfig'
import type { HoldingId, LandContractId, PersonId, PolityId, ProvinceId } from '../types/ids'
import type { PolityRank } from '../types/polity'
import { getPolityTerritorialStatus } from '../types/polity'
import { getRoleScore } from './abilitySelectors'
import { getPolityLeaderOrOwnerHouseLeader } from './officeSelectors'
import { politiesShareOwnerHouse } from './polityRelations'
import { getGrantorRank, getLandContractGrantor } from './landContractSelectors'

// v0.71 継承危機 (spec: 06-systems の継承危機の節)

// 国を束ねる力量 (0..120)。統治と統率を等しく見る。
export function getRulerCompetence(state: WorldState, personId: PersonId | undefined): number {
  if (personId === undefined) return 0
  return (
    (getRoleScore(state, personId, 'governance') + getRoleScore(state, personId, 'warCommand')) / 2
  )
}

// 本来の領地ではない持ち分。直轄地だけを数える (家臣に任せた土地は含めない)。
function getDirectHoldings(
  state: WorldState,
  polityId: PolityId,
): { total: number; foreign: number } {
  const homeland = new Set(state.polities[polityId]?.homelandHoldingIds ?? [])
  let total = 0
  let foreign = 0
  for (const contractId of state.landContractIndex.byGranteePolity[polityId] ?? []) {
    const holdingId = state.landContracts[contractId]?.holdingId
    if (!holdingId || state.holdingTerminalPolityCache[holdingId] !== polityId) continue
    total++
    if (!homeland.has(holdingId)) foreign++
  }
  return { total, foreign }
}

// 代替わりがもたらす危機の深さ。対象外の国は undefined。
export function calcRealmCrisisSeverity(
  state: WorldState,
  config: SimulationConfig,
  input: {
    polityId: PolityId
    previousLeaderId: PersonId | undefined
    successorId: PersonId
    contested: boolean
  },
): number | undefined {
  const { total, foreign } = getDirectHoldings(state, input.polityId)
  if (total === 0 || foreign < config.realmCrisisMinForeignHoldings) return undefined
  const competence = getRulerCompetence(state, input.successorId)
  // 前当主が分からないときは、見劣りの分を加えない。
  const previous =
    input.previousLeaderId !== undefined && state.persons[input.previousLeaderId]
      ? getRulerCompetence(state, input.previousLeaderId)
      : competence
  const conqueror = state.polities[input.polityId]?.conquestEra?.rulerPersonId
  const age = state.persons[input.successorId]?.age ?? config.realmCrisisYoungRulerAge
  return (
    config.realmCrisisForeignShareWeight * (foreign / total) +
    Math.max(0, previous - competence) +
    Math.max(0, config.realmCrisisWeakRulerCompetence - competence) +
    (age < config.realmCrisisYoungRulerAge ? config.realmCrisisYoungRulerSeverity : 0) +
    (input.contested ? config.realmCrisisContestedSeverity : 0) +
    // v0.72: 一代で築いた覇権は、主を失うと揺らぎやすい。
    (conqueror !== undefined && conqueror === input.previousLeaderId
      ? config.realmCrisisConquerorSeverity
      : 0)
  )
}

export type SecedableContract = {
  contractId: LandContractId
  holdingId: HoldingId
  provinceId: ProvinceId
}

// empire の契約のうち、rank の国がそのまま引き継げるもの。
//   上位・下位との格の順序が崩れる土地、反乱戦争中の土地、empire の首都がある Province は除く。
export function getSecedableContracts(
  state: WorldState,
  empirePolityId: PolityId,
  rank: PolityRank,
): SecedableContract[] {
  const empire = state.polities[empirePolityId]
  if (!empire) return []
  const result: SecedableContract[] = []
  for (const contractId of state.landContractIndex.byGranteePolity[empirePolityId] ?? []) {
    const contract = state.landContracts[contractId]
    if (!contract?.holdingId || contract.provinceId === empire.capitalProvinceId) continue
    // 反乱戦争の最中に占拠地の契約を動かすと、反乱側の決着処理が壊れる (planSeizureTransfer と同じ)。
    const inRevolt = (state.landContractIndex.byHolding[contract.holdingId] ?? []).some((id) => {
      const grantee = state.landContracts[id]?.granteePolityId
      return grantee !== undefined && state.polities[grantee]?.revoltState?.kind === 'revolting'
    })
    if (inRevolt) continue
    const grantor = getLandContractGrantor(state, contractId)
    if (!grantor || getGrantorRank(state, grantor) >= rank) continue
    const childId = state.landContractIndex.byParent[contractId]
    const child = childId ? state.landContracts[childId] : undefined
    const childRank = child ? state.polities[child.granteePolityId]?.rank : undefined
    if (childRank !== undefined && childRank <= rank) continue
    result.push({ contractId, holdingId: contract.holdingId, provinceId: contract.provinceId })
  }
  return result.sort((a, b) => (a.holdingId < b.holdingId ? -1 : a.holdingId > b.holdingId ? 1 : 0))
}

export type RestorationCandidate = {
  polityId: PolityId
  leaderId: PersonId
  contracts: SecedableContract[]
}

// 危機の国から旧領を取り戻せる、称号だけになった国。
export function getRestorationCandidates(
  state: WorldState,
  config: SimulationConfig,
  empirePolityId: PolityId,
): RestorationCandidate[] {
  const result: RestorationCandidate[] = []
  for (const polityId of (Object.keys(state.polities) as PolityId[]).sort()) {
    const polity = state.polities[polityId]
    if (!polity?.active || polity.ownerHouseId === undefined) continue
    if (getPolityTerritorialStatus(polity) !== 'titular') continue
    if (politiesShareOwnerHouse(state, polityId, empirePolityId)) continue
    const leaderId = getPolityLeaderOrOwnerHouseLeader(state, polityId)
    const leader = leaderId ? state.persons[leaderId] : undefined
    if (!leader?.alive || leader.age < config.adultAge) continue
    const homeland = new Set(polity.homelandHoldingIds ?? [])
    const contracts = getSecedableContracts(state, empirePolityId, polity.rank).filter((c) =>
      homeland.has(c.holdingId),
    )
    if (contracts.length > 0) result.push({ polityId, leaderId: leader.id, contracts })
  }
  return result
}

// from からの隣接 Province の段数。つながっていない Province は含まれない。
export function getProvinceDistances(
  state: WorldState,
  from: ProvinceId,
): ReadonlyMap<ProvinceId, number> {
  const distances = new Map<ProvinceId, number>([[from, 0]])
  const queue: ProvinceId[] = [from]
  for (let i = 0; i < queue.length; i++) {
    const current = queue[i]!
    for (const next of state.provinces[current]?.neighbors ?? []) {
      if (distances.has(next)) continue
      distances.set(next, distances.get(current)! + 1)
      queue.push(next)
    }
  }
  return distances
}

// 旧国が 1 回の判定で復活する確率。危機が深く、旧領が遠く、旧国の当主が優れているほど高い。
export function calcRestorationChance(
  state: WorldState,
  config: SimulationConfig,
  empirePolityId: PolityId,
  candidate: RestorationCandidate,
): number {
  const empire = state.polities[empirePolityId]
  if (!empire?.realmCrisis) return 0
  const distances = getProvinceDistances(state, empire.capitalProvinceId)
  const farthest = Math.max(1, ...distances.values())
  const nearestHomeland = Math.min(
    ...candidate.contracts.map((c) => distances.get(c.provinceId) ?? farthest),
  )
  const distanceFactor = 0.75 + 0.5 * (nearestHomeland / farthest)
  const ambition = state.persons[candidate.leaderId]?.traits.ambition ?? 0
  const claimantFactor = 0.5 + getRulerCompetence(state, candidate.leaderId) / 100 + 0.5 * ambition
  const ruler = getRulerCompetence(state, getPolityLeaderOrOwnerHouseLeader(state, empirePolityId))
  const rulerFactor = Math.max(0.5, 1.5 - ruler / 60)
  const severityFactor = empire.realmCrisis.severity / config.realmCrisisThreshold
  return Math.min(
    1,
    config.polityRestorationChance * severityFactor * distanceFactor * claimantFactor * rulerFactor,
  )
}

// 後継を争う人物が持ち出す土地。首都から最も遠い Province を起点に、近い順にまとめて選ぶ。
export function selectPartitionContracts(
  state: WorldState,
  config: SimulationConfig,
  empirePolityId: PolityId,
  rank: PolityRank,
): SecedableContract[] {
  const empire = state.polities[empirePolityId]
  if (!empire) return []
  const contracts = getSecedableContracts(state, empirePolityId, rank).filter(
    (c) => state.holdingTerminalPolityCache[c.holdingId] === empirePolityId,
  )
  const count = Math.floor(
    getDirectHoldings(state, empirePolityId).total * config.realmPartitionMaxShare,
  )
  if (contracts.length === 0 || count === 0) return []
  const fromCapital = getProvinceDistances(state, empire.capitalProvinceId)
  const byDistance = (distances: ReadonlyMap<ProvinceId, number>, c: SecedableContract): number =>
    distances.get(c.provinceId) ?? Infinity
  // sort は安定なので、同じ距離なら holdingId 順が保たれる。
  const seat = [...contracts].sort((a, b) =>
    compare(byDistance(fromCapital, b), byDistance(fromCapital, a)),
  )[0]!
  const fromSeat = getProvinceDistances(state, seat.provinceId)
  return [...contracts]
    .sort((a, b) => compare(byDistance(fromSeat, a), byDistance(fromSeat, b)))
    .slice(0, count)
}

// Infinity 同士の引き算 (NaN) を避ける比較。
function compare(a: number, b: number): number {
  return a < b ? -1 : a > b ? 1 : 0
}
