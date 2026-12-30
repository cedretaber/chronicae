import type { TickContext } from './context'
import { createSimEvent } from './context'
import type { LandContractDefault } from '../types/landContractDefault'
import type { WorldState } from '../types/world'
import { nameParam, entityRef } from '../types/event'
import {
  changeLandContractDefaultStatusMut,
  isLandContractDefaultStale,
} from '../mutations/landContractDefaultMutations'
import { removeObligationPressuresMut } from '../mutations/pressureMutations'
import { cancelEnforceProjectMut } from '../mutations/projectMutations'
import { getPolityNameRefForEmit } from '../selectors/nameRefSelectors'

// active な LandContractDefault のうち、契約や holding が消えたもの、当事者が入れ替わったもの
//   (isLandContractDefaultStale) を cancelled にする。放置すると年末 integrity の FK 検査を踏むか、
//   時効で無関係な国の契約を取り除いてしまう。
//   4 週ごとの obligationConsistencySystem と、土地の移動がすべて終わった後の weekly sweep の両方から呼ぶ。
//   v0.69: 以前の weekly sweep は契約の消滅だけを見て resolved にし、取り立ての Project を残していた。
//   RNG 非消費・決定論 (sorted iteration)。
export function cancelOrphanedLandContractDefaults(ctx: TickContext): TickContext {
  const orphaned: LandContractDefault[] = []
  for (const id of Object.values(ctx.state.landContractDefaultIndex.byContract).sort()) {
    const d = ctx.state.landContractDefaults[id]
    if (d?.status === 'active' && isLandContractDefaultStale(ctx.state, d)) orphaned.push(d)
  }
  if (orphaned.length === 0) return ctx

  const ws: WorldState = {
    ...ctx.state,
    landContractDefaults: { ...ctx.state.landContractDefaults },
    landContractDefaultIndex: {
      byHolding: { ...ctx.state.landContractDefaultIndex.byHolding },
      byContract: { ...ctx.state.landContractDefaultIndex.byContract },
      byClaimantPolity: { ...ctx.state.landContractDefaultIndex.byClaimantPolity },
      byOccupierPolity: { ...ctx.state.landContractDefaultIndex.byOccupierPolity },
    },
    pressures: { ...ctx.state.pressures },
    pressureIndex: {
      byTarget: { ...ctx.state.pressureIndex.byTarget },
      bySource: { ...ctx.state.pressureIndex.bySource },
      byDiplomaticPlay: { ...ctx.state.pressureIndex.byDiplomaticPlay },
      byProject: { ...ctx.state.pressureIndex.byProject },
    },
    projects: { ...ctx.state.projects },
    projectIndex: {
      byOwner: { ...ctx.state.projectIndex.byOwner },
      byAim: { ...ctx.state.projectIndex.byAim },
      byParentProject: { ...ctx.state.projectIndex.byParentProject },
      byCreatorPerson: { ...ctx.state.projectIndex.byCreatorPerson },
      bySupervisorPerson: { ...ctx.state.projectIndex.bySupervisorPerson },
      byRelatedEntity: { ...ctx.state.projectIndex.byRelatedEntity },
    },
  }
  let next: TickContext = { ...ctx, state: ws }

  for (const d of orphaned) {
    changeLandContractDefaultStatusMut(ws, d.id, 'cancelled')
    removeObligationPressuresMut(ws, { kind: 'land_contract_default', id: d.id })
    if (d.activeEnforceProjectId) {
      cancelEnforceProjectMut(ws, d.activeEnforceProjectId, 'obligation_terminal')
    }
    // FK 免除の terminal entity だが、emit 時点で参照先が残っていれば ref に乗せる
    const holding = ws.holdings[d.holdingId]
    const provinceNameKey = holding ? (ws.provinces[holding.provinceId]?.nameKey ?? '') : ''
    const claimantRef = getPolityNameRefForEmit(ws, d.claimantPolityId)
    const occupierRef = getPolityNameRefForEmit(ws, d.occupiedByPolityId)
    const { event, ctx: ctxEv } = createSimEvent(next, {
      type: 'LAND_CONTRACT_DEFAULT_CANCELLED',
      importance: 'minor',
      messageKey: 'land_contract_default.cancelled',
      messageParams: {
        claimant: nameParam(claimantRef.category, claimantRef.nameKey),
        occupier: nameParam(occupierRef.category, occupierRef.nameKey),
        province: nameParam('province', provinceNameKey),
      },
      entityRefs: [
        ...(ws.polities[d.occupiedByPolityId]
          ? [entityRef('polity', d.occupiedByPolityId, 'occupier', occupierRef.nameKey)]
          : []),
        ...(ws.polities[d.claimantPolityId]
          ? [entityRef('polity', d.claimantPolityId, 'claimant', claimantRef.nameKey)]
          : []),
        ...(holding ? [entityRef('holding', d.holdingId, 'holding')] : []),
        ...(holding
          ? [entityRef('province', holding.provinceId, 'province', provinceNameKey)]
          : []),
      ],
    })
    next = { ...ctxEv, events: [...ctxEv.events, event] }
  }
  return next
}
