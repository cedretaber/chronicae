import type { ClaimId, HoldingId, PolityId, SeizureProcessId, WarId, LandContractId } from './ids'

// v0.65 Claim: 過去に Holding を失った Polity が保持する法的請求権。
//   押領 (SeizureProcess) / War 敗北 / LandContract 解消により発生する。
export type ClaimOrigin =
  | { kind: 'seizure_loss'; seizureProcessId: SeizureProcessId }
  | { kind: 'war_loss'; warId: WarId }
  | { kind: 'contract_dissolved'; landContractId: LandContractId }
  // v0.71: 継承危機で独立された
  | { kind: 'secession'; secededPolityId: PolityId }

export type ClaimStatus = 'active' | 'exercised' | 'expired' | 'voided'

export type Claim = {
  id: ClaimId
  holdingId: HoldingId
  claimantPolityId: PolityId
  origin: ClaimOrigin
  strength: number
  createdWeek: number
  status: ClaimStatus
}

export type ClaimIndex = {
  byClaimant: Record<string, ClaimId[]>
  byHolding: Record<string, ClaimId[]>
}
