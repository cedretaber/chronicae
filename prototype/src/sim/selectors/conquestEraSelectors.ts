import type { WorldState } from '../types/world'
import type { SimulationConfig } from '../config/defaultConfig'
import type { PolityId } from '../types/ids'
import type { ConquestEra } from '../types/polity'
import { getPolityTerritorialStatus } from '../types/polity'
import {
  getPolityHoldingCount,
  getPolityTerminalProvinceIds,
  getProvinceHoldings,
} from './landContractSelectors'
import { getPolityLeader } from './officeSelectors'
import { getSeizableHoldingOwner } from './seizureProgressSelectors'
import { getRulerCompetence } from './realmCrisisSelectors'

// v0.72 覇業の時代 (spec: 06-systems の覇業の時代の節)

// 隣の Province に、いま押領で奪える見込みのある土地があるか。
export function hasSeizableNeighbor(
  state: WorldState,
  config: SimulationConfig,
  polityId: PolityId,
): boolean {
  return getPolityTerminalProvinceIds(state, polityId).some((provinceId) =>
    (state.provinces[provinceId]?.neighbors ?? []).some((neighborId) =>
      getProvinceHoldings(state, neighborId).some(
        (holding) => getSeizableHoldingOwner(state, config, polityId, holding) !== undefined,
      ),
    ),
  )
}

// 覇業の時代を始められる国なら、その記録を返す。
export function planConquestEra(
  state: WorldState,
  config: SimulationConfig,
  polityId: PolityId,
): ConquestEra | undefined {
  const polity = state.polities[polityId]
  if (!polity?.active || polity.ownerHouseId === undefined || polity.realmCrisis) return undefined
  if (getPolityTerritorialStatus(polity) === 'titular') return undefined
  const rulerId = getPolityLeader(state, polityId)
  const ruler = rulerId ? state.persons[rulerId] : undefined
  if (!ruler?.alive || ruler.age < config.adultAge) return undefined
  if (ruler.traits.ambition < config.conquestEraMinAmbition) return undefined
  if (getRulerCompetence(state, ruler.id) < config.conquestEraMinCompetence) return undefined
  // 覇業の時代の力をもってしても攻める相手がいなければ、始めない。
  const era = {
    rulerPersonId: ruler.id,
    startedWeek: state.absoluteWeek,
    startHoldingCount: getPolityHoldingCount(state, polityId),
  }
  const inEra = {
    ...state,
    polities: { ...state.polities, [polityId]: { ...polity, conquestEra: era } },
  }
  return hasSeizableNeighbor(inEra, config, polityId) ? era : undefined
}
