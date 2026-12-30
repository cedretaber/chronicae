import type { RngState } from '../rng/rng'
import type {
  ProvinceId,
  PolityId,
  HouseId,
  PersonId,
  PopGroupId,
  HouseShareId,
  OfficeAssignmentId,
  LandContractId,
  FactionId,
  FactionMembershipId,
  ProjectId,
  DiplomaticPlayId,
  DiplomaticOfferId,
  WarId,
  PressureId,
  StateRegionId,
  HoldingId,
  HoldingOfficeAssignmentId,
  HoldingImprovementId,
  GoalId,
  AimId,
  DecisionReasonId,
  TaskId,
  PersonActivityLogId,
  ClanId,
  RegimentId,
  RegimentBarracksId,
  BattleId,
  BattleLogId,
  PoliticalRightId,
  PersonReputationId,
  InfluenceModifierId,
  CrisisId,
  RealEstateAssetId,
  RealEstateSeizureId,
  LandContractDefaultId,
  MerchantCompanyId,
  MerchantCompanyEstablishmentId,
  TradeRouteId,
  MerchantCompanyShareId,
  ClaimId,
  SeizureProcessId,
} from './ids'
import type { Province } from './province'
import type { Polity } from './polity'
import type { House } from './house'
import type { Person } from './person'
import type { SimEvent } from './event'
import type { PopGroup, PopIndex } from './popGroup'
import type { HouseShare, OfficeAssignment, HouseShareIndex, OfficeIndex } from './office'
import type {
  LandContract,
  LandContractIndex,
  PolityIndex,
  Holding,
  HoldingTerminalPolityCache,
  HoldingOfficeAssignment,
  HoldingOfficeIndex,
} from './landContract'
import type { Faction, FactionMembership, FactionIndex } from './faction'
import type { Clan } from './clan'
import type { HoldingImprovement, HoldingImprovementIndex } from './holdingImprovement'
import type { RealEstateAsset, RealEstateAssetIndex } from './realEstateAsset'
import type {
  MerchantCompany,
  MerchantCompanyEstablishment,
  TradeRoute,
  MerchantCompanyShare,
  MerchantCompanyIndex,
  MerchantCompanyEstablishmentIndex,
  TradeRouteIndex,
  MerchantCompanyShareIndex,
} from './merchant'
import type { MarketResourcePriceState, HoldingResourceRevenueSnapshot } from './resourceEconomy'
import type { MonthlyPopMobilitySnapshot } from './popMobility'
import type { MonthlyPopChangeSnapshot } from './popChange'
import type { RealEstateSeizure, RealEstateSeizureIndex } from './realEstateSeizure'
import type { LandContractDefault, LandContractDefaultIndex } from './landContractDefault'
import type { Claim, ClaimIndex } from './claim'
import type { SeizureProcess, SeizureProcessIndex } from './seizureProcess'
import type { Project, ProjectIndex } from './project'
import type { DiplomaticPlay, DiplomaticOffer } from './diplomaticPlay'
import type { War, WarIndex } from './war'
import type { Regiment, RegimentIndex } from './regiment'
import type { RegimentBarracks, RegimentBarracksIndex } from './regimentBarracks'
import type { Battle, BattleIndex } from './battle'
import type { BattleLog, BattleLogIndex } from './battleLog'
import type { Pressure, PressureIndex } from './pressure'
import type { Crisis, CrisisIndex } from './crisis'
import type { PoliticalRight, PoliticalRightIndex } from './politicalRight'
import type { PersonReputation, PersonReputationIndex } from './personReputation'
import type { InfluenceModifier, InfluenceModifierIndex } from './influenceModifier'
import type { StateRegion } from './stateRegion'
import type { Goal, Aim, DecisionReason, GoalIndex, AimIndex } from './goal'
import type {
  Task,
  TaskIndex,
  PersonActivityLog,
  PersonActivityLogIndex,
  WaitingAimIndex,
} from './task'

export type WorldState = {
  currentYear: number
  currentWeekOfYear: number
  absoluteWeek: number
  provinces: Record<ProvinceId, Province>
  holdings: Record<HoldingId, Holding>
  states: Record<StateRegionId, StateRegion>
  polities: Record<PolityId, Polity>
  houses: Record<HouseId, House>
  persons: Record<PersonId, Person>
  livingPersonIds: PersonId[]
  // v0.45.1: worldgen 完了時の生存人口 (placeholder 除く)。人口閾値 (出生倍率の
  //   critical/target/high 帯) の基準値。マップ規模 (preset) に閾値を比例させるために持つ。
  //   optional: 未設定 (古い fixture 等) では出生倍率制御が無効 (常に 1.0)
  worldgenLivingPersonsBaseline?: number
  popGroups: Record<PopGroupId, PopGroup>
  popIndex: PopIndex
  houseShares: Record<HouseShareId, HouseShare>
  officeAssignments: Record<OfficeAssignmentId, OfficeAssignment>
  landContracts: Record<LandContractId, LandContract>
  holdingOfficeAssignments: Record<HoldingOfficeAssignmentId, HoldingOfficeAssignment>
  holdingOfficeIndex: HoldingOfficeIndex
  houseShareIndex: HouseShareIndex
  officeIndex: OfficeIndex
  landContractIndex: LandContractIndex
  holdingTerminalPolityCache: HoldingTerminalPolityCache
  polityIndex: PolityIndex
  factions: Record<FactionId, Faction>
  factionMemberships: Record<FactionMembershipId, FactionMembership>
  factionIndex: FactionIndex
  // v0.32 Clan
  clans: Record<ClanId, Clan>
  // v0.27 HoldingImprovement
  holdingImprovements: Record<HoldingImprovementId, HoldingImprovement>
  holdingImprovementIndex: HoldingImprovementIndex
  nextHoldingImprovementId: number
  // v0.52 RealEstateAsset
  realEstateAssets: Record<RealEstateAssetId, RealEstateAsset>
  realEstateAssetIndex: RealEstateAssetIndex
  nextRealEstateAssetId: number
  // v0.61 商会・交易システム
  merchantCompanies: Record<MerchantCompanyId, MerchantCompany>
  merchantCompanyIndex: MerchantCompanyIndex
  nextMerchantCompanyId: number
  merchantCompanyEstablishments: Record<
    MerchantCompanyEstablishmentId,
    MerchantCompanyEstablishment
  >
  merchantCompanyEstablishmentIndex: MerchantCompanyEstablishmentIndex
  nextMerchantCompanyEstablishmentId: number
  tradeRoutes: Record<TradeRouteId, TradeRoute>
  tradeRouteIndex: TradeRouteIndex
  nextTradeRouteId: number
  merchantCompanyShares: Record<MerchantCompanyShareId, MerchantCompanyShare>
  merchantCompanyShareIndex: MerchantCompanyShareIndex
  nextMerchantCompanyShareId: number
  // §20.7 再興 cooldown 追跡 (dissolved record は purge されるため明示保持)。
  //   StateRegionId → 最後の dissolution / refounding 週。
  merchantFoundingCooldownByState: Record<string, number>
  // v0.54 資源経済 read-model (ResourceEconomySystem が月次出力。next*Id 不要)
  marketResourcePrices: Record<string, MarketResourcePriceState>
  monthlyHoldingResourceRevenue: Record<HoldingId, HoldingResourceRevenueSnapshot>
  // v0.56 POP mobility read-model (PopMigrationSystem が月次出力。latest のみ。optional 開始)
  monthlyPopMobility?: MonthlyPopMobilitySnapshot
  // v0.59 POP 人口変動 read-model (先月の自然増減 + 移住。PopSystem が月初リセット生成、
  //   CrisisSystem / PopMigrationSystem が in-place 累積。latest のみ。optional 開始)
  monthlyPopChange?: MonthlyPopChangeSnapshot
  // v0.53 RealEstateSeizure (押領)
  realEstateSeizures: Record<RealEstateSeizureId, RealEstateSeizure>
  realEstateSeizureIndex: RealEstateSeizureIndex
  nextRealEstateSeizureId: number
  // v0.53 LandContractDefault (土地契約不履行)
  landContractDefaults: Record<LandContractDefaultId, LandContractDefault>
  landContractDefaultIndex: LandContractDefaultIndex
  nextLandContractDefaultId: number
  // v0.65 Claim / SeizureProcess (押領・請求権)
  claims: Record<ClaimId, Claim>
  claimIndex: ClaimIndex
  nextClaimId: number
  seizureProcesses: Record<SeizureProcessId, SeizureProcess>
  seizureProcessIndex: SeizureProcessIndex
  nextSeizureProcessId: number
  // v0.26 Project system
  projects: Record<ProjectId, Project>
  projectIndex: ProjectIndex
  // v0.22 Goal/Aim system
  goals: Record<GoalId, Goal>
  aims: Record<AimId, Aim>
  decisionReasons: Record<DecisionReasonId, DecisionReason>
  goalIndex: GoalIndex
  aimIndex: AimIndex
  diplomaticPlays: Record<DiplomaticPlayId, DiplomaticPlay>
  diplomaticOffers: Record<DiplomaticOfferId, DiplomaticOffer>
  // v0.34 War
  wars: Record<WarId, War>
  warIndex: WarIndex
  // v0.64 RegimentBarracks
  regimentBarracks: Record<RegimentBarracksId, RegimentBarracks>
  regimentBarracksIndex: RegimentBarracksIndex
  nextRegimentBarracksId: number
  // v0.36 Regiment / Battle
  regiments: Record<RegimentId, Regiment>
  regimentIndex: RegimentIndex
  nextRegimentId: number
  battles: Record<BattleId, Battle>
  battleIndex: BattleIndex
  nextBattleId: number
  // v0.49 BattleLog (後年参照用の恒久戦場ログ。Battle entity と異なり war cleanup で消えない。§15,§19)
  battleLogs: Record<BattleLogId, BattleLog>
  battleLogIndex: BattleLogIndex
  nextBattleLogId: number
  // v0.29 Pressure
  pressures: Record<PressureId, Pressure>
  pressureIndex: PressureIndex
  // v0.48 Crisis (災害・戦災・反乱前段)
  crises: Record<CrisisId, Crisis>
  crisisIndex: CrisisIndex
  nextCrisisId: number
  // v0.42 PoliticalRight
  politicalRights: Record<PoliticalRightId, PoliticalRight>
  politicalRightIndex: PoliticalRightIndex
  nextPoliticalRightId: number
  // v0.44 PersonReputation
  personReputations: Record<PersonReputationId, PersonReputation>
  personReputationIndex: PersonReputationIndex
  nextPersonReputationId: number
  // v0.51 InfluenceModifier (陰謀リファイン): 影響力の符号付き・期限付き修正項
  influenceModifiers: Record<InfluenceModifierId, InfluenceModifier>
  influenceModifierIndex: InfluenceModifierIndex
  nextInfluenceModifierId: number
  // v0.23 Task/ActivityLog
  tasks: Record<TaskId, Task>
  taskIndex: TaskIndex
  // perf (v0.47): person key (PersonId as string) → ログ束の 2 層構造。
  //   sim は PAL を必ず byPerson (index) 経由でしか読まないため、flat map だと
  //   draft 初期化の全 spread (年100で ~6,800 件) が 4 system に共通の税になっていた。
  //   2 層化で書き込み時は当人バケット (≤ maxActivityLogsPerPerson 件) のコピーで済む。
  //   表示順・rotate 順の正本は従来どおり personActivityLogIndex.byPerson の配列。
  personActivityLogs: Record<string, Record<PersonActivityLogId, PersonActivityLog>>
  personActivityLogIndex: PersonActivityLogIndex
  waitingAimIds: WaitingAimIndex
  // v0.22
  nextGoalId: number
  nextAimId: number
  nextDecisionReasonId: number
  nextHouseShareId: number
  nextOfficeAssignmentId: number
  nextLandContractId: number
  nextHoldingOfficeAssignmentId: number
  nextFactionId: number
  nextFactionMembershipId: number
  // v0.26
  nextProjectId: number
  nextDiplomaticPlayId: number
  nextDiplomaticOfferId: number
  // v0.34
  nextWarId: number
  // v0.29
  nextPressureId: number
  // v0.23
  nextTaskId: number
  nextPersonActivityLogId: number
  // v0.24
  nextPopGroupId: number
  // v0.32
  nextClanId: number
  // 調査 §4.5: person/house/polity の next index を永続化 (毎 tick の O(n) スキャン廃止)。
  // person は worldgen と runtime で `pe-` を共有、house/polity は worldgen `h-`/`c-` と
  // runtime `dh-`/`dp-` で別名前空間 (worldgen 直後はそれぞれ 0)。
  // optional: production (worldgen) は必ずセットし createTickContext は永続値を読む (perf)。
  // 未設定の WorldState (テスト fixture 等) は createTickContext が従来の scan に fallback する
  // ため挙動は完全に保たれる。
  nextPersonIndex?: number
  nextHouseIndex?: number
  nextPolityIndex?: number
}

export type SimulationSession = {
  initialSeed: string
  currentState: WorldState
  rng: RngState
  eventHistory: SimEvent[]
}
