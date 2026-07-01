import type { WorldState } from '../types/world'
import type { PolityId, HoldingId, ClaimId } from '../types/ids'
import { createClaimId } from '../types/ids'
import type { Claim, ClaimOrigin } from '../types/claim'
import type { SimulationConfig } from '../config/defaultConfig'

// v0.65 Claim: 過去に Holding を失った Polity が保持する法的請求権。
// 押領 (SeizureProcess) / War 敗北 / LandContract 解消により発生する (§ claim.ts)。
// index は claims Record と同様、terminal 化 (expired/voided/exercised) しても除去しない
// (claimDecaySystem.ts 参照。cleanup は将来 task の責務)。

function pushIdx(slot: ClaimId[] | undefined, id: ClaimId): ClaimId[] {
  return slot ? [...slot, id] : [id]
}

export function createClaimFromLostTerritoryMut(
  draft: WorldState,
  _config: SimulationConfig,
  claimantPolityId: PolityId,
  holdingId: HoldingId,
  origin: ClaimOrigin,
  strength: number,
  absoluteWeek: number,
): ClaimId {
  const id = createClaimId(draft.nextClaimId++)
  const claim: Claim = {
    id,
    holdingId,
    claimantPolityId,
    origin,
    strength,
    createdWeek: absoluteWeek,
    status: 'active',
  }
  draft.claims[id] = claim

  const claimantKey = claimantPolityId as string
  draft.claimIndex.byClaimant[claimantKey] = pushIdx(draft.claimIndex.byClaimant[claimantKey], id)
  const holdingKey = holdingId as string
  draft.claimIndex.byHolding[holdingKey] = pushIdx(draft.claimIndex.byHolding[holdingKey], id)

  return id
}
