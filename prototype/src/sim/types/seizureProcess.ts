import type {
  SeizureProcessId,
  HoldingId,
  PolityId,
  ProjectId,
  DiplomaticPlayId,
  ClaimId,
  AimId,
} from './ids'

// v0.65 SeizureProcess: 他 Polity 領有の Holding を武力・策謀で奪取しようとする進行中プロセス。
export type SeizureProcessStatus = 'active' | 'contested' | 'succeeded' | 'failed' | 'cancelled'

export type SeizureProcess = {
  id: SeizureProcessId
  holdingId: HoldingId
  aggressorPolityId: PolityId
  defenderPolityId: PolityId
  status: SeizureProcessStatus
  aggressorProgress: number
  defenderProgress: number
  aggressorProgressRate: number
  defenderProgressRate: number
  startedWeek: number
  deadlineWeek: number
  aggressorProjectId: ProjectId
  defenderProjectId?: ProjectId
  contestingPlayId?: DiplomaticPlayId
  claimId?: ClaimId
  aimId: AimId
}

export type SeizureProcessIndex = {
  byHolding: Record<string, SeizureProcessId>
  byAggressor: Record<string, SeizureProcessId[]>
  byDefender: Record<string, SeizureProcessId[]>
}
