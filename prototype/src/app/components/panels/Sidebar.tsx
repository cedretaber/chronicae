import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useEntityName } from '@/app/hooks/useEntityName'
import { getPolityShortName, getHouseDisplayName } from '@/app/hooks/entityNameHelpers'
import { getPolityLegitimacy, getPolityStability } from '@sim/selectors/statusSelectors'
import type { SimEvent } from '@sim/types/event'
import { hasEntityId } from '@sim/types/event'
import { useSimulationStore, type DetailWindow } from '@/app/stores/simulationStore'
import { CHROME } from '@/app/theme/chrome'
import type { Polity } from '@/sim/types/polity'
import type { PolityId, HouseId, PersonId, ProjectId } from '@/sim/types/ids'
import type { House } from '@/sim/types/house'
import type { Person } from '@/sim/types/person'
import type { WorldState } from '@/sim/types/world'
import type { Faction } from '@/sim/types/faction'
import type { DiplomaticPlay } from '@/sim/types/diplomaticPlay'
import type { War } from '@/sim/types/war'
import type { OrganizationRef } from '@/sim/types/office'
import { getWarPrimaryAttacker, getWarPrimaryDefender } from '@sim/mutations/warMutations'
import { getHousePrimaryPolityId } from '@sim/selectors/polityRelations'
import {
  formatScore,
  formatPower,
  formatPolityRank,
  formatYearMonthWeek,
  formatAmount,
} from '@/app/utils/format'
import {
  IconCircleNumber1,
  IconCircleNumber2,
  IconCircleNumber3,
  IconCircleNumber4,
  IconCircleNumber5,
  IconCircleNumber6,
  IconCircleNumber7,
  IconCircleNumber8,
  IconCircleNumber9,
} from '@tabler/icons-react'

// 派閥の入れ子階層 (N 次派閥) を表す数字円アイコン。tier=1..9 を index で引く。
const TIER_ICONS = [
  IconCircleNumber1,
  IconCircleNumber2,
  IconCircleNumber3,
  IconCircleNumber4,
  IconCircleNumber5,
  IconCircleNumber6,
  IconCircleNumber7,
  IconCircleNumber8,
  IconCircleNumber9,
]
// 深いほど目立つ配色 (1 次=控えめ / 2 次=青 / 3 次以上=琥珀)。
function tierColorClass(tier: number): string {
  if (tier <= 1) return 'text-gray-400'
  if (tier === 2) return 'text-sky-400'
  return 'text-amber-400'
}
import { inferWatchlistType, type WatchlistType } from '@/app/utils/watchlist'
import { weekToYearMonthWeek } from '@sim/utils/timeUtils'
import { useSidebarData, SECTION_KEYS, type SectionKey } from '@/app/hooks/useSidebarData'
import type { StateRegion } from '@/sim/types/stateRegion'
import type { MerchantCompany } from '@/sim/types/merchant'
import { RESOURCE_KINDS } from '@sim/types/resource'
import { RESOURCE_PRICE_DEFINITIONS } from '@sim/config/resourceEconomyDefinitions'
import { marketResourcePriceKey } from '@sim/types/resourceEconomy'

function getRecentEventCount(
  watchId: string,
  eventHistory: SimEvent[],
  currentYear: number,
  currentWeekOfYear: number,
): number {
  const cutoffWeek = currentYear * 48 + currentWeekOfYear - 48
  return eventHistory.filter((e) => {
    const eWeek = e.year * 48 + e.weekOfYear
    return eWeek >= cutoffWeek && hasEntityId(e, watchId)
  }).length
}

function PolityRow({
  polity,
  color,
  militaryPower,
  isSelected,
  onClick,
  worldState,
}: {
  polity: Polity
  color: string
  militaryPower: number
  isSelected: boolean
  onClick: () => void
  worldState: WorldState | null
}) {
  const resolveName = useEntityName()
  const legitimacy = worldState ? getPolityLegitimacy(worldState, polity.id) : 50
  const config = useSimulationStore((s) => s.config)
  const stability = worldState ? getPolityStability(worldState, config, polity.id) : 50
  return (
    <div
      className={`cursor-pointer px-3 py-1.5 text-sm hover:bg-gray-700 ${
        isSelected ? 'bg-blue-700' : ''
      }`}
      onClick={onClick}
    >
      <div className="flex items-center gap-2">
        <span className="inline-block h-3 w-3 shrink-0 rounded-sm" style={{ background: color }} />
        <span className="font-bold">{getPolityShortName(worldState, resolveName, polity.id)}</span>
      </div>
      <div className="text-gray-300">
        Leg: {formatScore(legitimacy)} | Stab: {formatScore(stability)} | Mil:{' '}
        {formatPower(militaryPower)}
      </div>
    </div>
  )
}

function HouseRow({
  house,
  polityName,
  polityColor,
  provinceCount,
  isSelected,
  onClick,
}: {
  house: House
  provinceCount: number
  polityName: string
  polityColor: string
  isSelected: boolean
  onClick: () => void
}) {
  const resolveName = useEntityName()
  return (
    <div
      className={`cursor-pointer px-3 py-1.5 text-sm hover:bg-gray-700 ${
        isSelected ? 'bg-blue-700' : ''
      }`}
      onClick={onClick}
    >
      <div className="font-bold">{getHouseDisplayName(resolveName, house, house.nameKey)}</div>
      <div className="flex items-center gap-1.5 text-xs text-gray-400">
        <span
          className="inline-block h-2 w-2 shrink-0 rounded-sm"
          style={{ background: polityColor }}
        />
        <span>{polityName}</span>
      </div>
      <div className="text-gray-300">
        Prestige: {formatScore(house.legacyPrestige)} | Provinces: {provinceCount}
      </div>
    </div>
  )
}

function PersonRow({
  person,
  score,
  isSelected,
  onClick,
}: {
  person: Person
  score: number
  isSelected: boolean
  onClick: () => void
}) {
  const resolveName = useEntityName()
  const { t } = useTranslation()
  return (
    <div
      className={`cursor-pointer px-3 py-1.5 text-sm hover:bg-gray-700 ${
        isSelected ? 'bg-blue-700' : ''
      }`}
      onClick={onClick}
    >
      <div className="flex items-center justify-between">
        <span className="font-bold">
          {resolveName('person', person.nameKey, person.nameKey)}
          {/* v0.45 天才マーク */}
          {person.geniusType !== undefined && (
            <span
              className="ml-1 text-purple-400"
              title={t(`enum.geniusType.${person.geniusType}`, { ns: 'events' })}
            >
              ✦
            </span>
          )}
        </span>
        <span className="text-xs text-yellow-400">{Math.round(score)}</span>
      </div>
      <div className="text-gray-300">
        Age: {person.age} | Governance:{' '}
        {(Math.round(
          person.abilities.numeracy * 0.3 +
            person.abilities.learning * 0.3 +
            person.abilities.charisma * 0.2 +
            person.abilities.insight * 0.2,
        ) /
          10) *
          10}{' '}
        | WarCommand:{' '}
        {(Math.round(
          person.abilities.command * 0.6 +
            person.abilities.insight * 0.2 +
            person.abilities.learning * 0.1 +
            person.abilities.valor * 0.1,
        ) /
          10) *
          10}{' '}
        | Valor: {person.abilities.valor} | Charisma: {person.abilities.charisma}
      </div>
    </div>
  )
}

function FactionRow({
  faction,
  leaderName,
  memberCount,
  tier,
  isSelected,
  onClick,
}: {
  faction: Faction
  leaderName: string
  memberCount: number
  tier: number
  isSelected: boolean
  onClick: () => void
}) {
  const { t } = useTranslation()
  const founded = weekToYearMonthWeek(faction.foundingWeek)
  return (
    <div
      className={`cursor-pointer px-3 py-1.5 text-sm hover:bg-gray-700 ${
        isSelected ? 'bg-blue-700' : ''
      }`}
      onClick={onClick}
    >
      <div className="flex items-center gap-1.5">
        <span className="font-bold">{leaderName}</span>
        {(() => {
          const TierIcon = TIER_ICONS[tier - 1] ?? IconCircleNumber9
          return (
            <TierIcon
              size={18}
              stroke={2}
              className={`shrink-0 ${tierColorClass(tier)}`}
              aria-label={t('sidebar.faction_tier', { tier })}
            />
          )
        })()}
      </div>
      <div className="text-xs text-gray-400">
        {t('detail.faction.leader')}: {leaderName}
      </div>
      <div className="text-gray-300">
        {t('detail.faction.members')}: {memberCount} | {t('detail.faction.founded')}:{' '}
        {formatYearMonthWeek(founded.year, founded.month, founded.weekOfMonth)}
      </div>
    </div>
  )
}

// v0.18 Stage E/F §21: Active DiplomaticPlay 一覧の row
function PlayRow({
  play,
  world,
  onClick,
}: {
  play: DiplomaticPlay
  world: WorldState | null | undefined
  onClick: () => void
}) {
  const { t } = useTranslation()
  const resolveName = useEntityName()
  const kindLabel: Record<string, string> = {
    revolt_negotiation: t('sidebar.play_kind.revolt'),
    land_claim: t('sidebar.play_kind.claim'),
    contract_tax_revision: t('sidebar.play_kind.tax'),
    subjugation: t('sidebar.play_kind.subjugation'),
    seizure_ultimatum: t('sidebar.play_kind.seizure'),
  }
  const statusBadge: Record<string, { label: string; bg: string }> = {
    active: { label: t('sidebar.play_status.active'), bg: 'bg-blue-700' },
    escalated: { label: t('sidebar.play_status.escalated'), bg: 'bg-red-700' },
  }

  const initiatorName = getPolityShortName(world, resolveName, play.initiator.id as PolityId)
  const targetName = getPolityShortName(world, resolveName, play.target.id as PolityId)
  const badge = statusBadge[play.status] ?? { label: play.status, bg: 'bg-gray-600' }
  const kindLabelText = kindLabel[play.kind] ?? play.kind
  const hasOffer = play.offerHistoryIds.length > 0
  const naturePrefix = play.kind === 'land_claim' ? (hasOffer ? '\u{1F4B0} ' : '\u{2694} ') : ''

  return (
    <div
      className="cursor-pointer border-b border-gray-700/50 px-3 py-1.5 text-sm hover:bg-gray-700"
      onClick={onClick}
    >
      <div className="flex items-center gap-2">
        <span className="rounded bg-gray-600 px-1.5 py-0.5 text-xs text-white">
          {naturePrefix}
          {kindLabelText}
        </span>
        <span className={`rounded px-1.5 py-0.5 text-xs text-white ${badge.bg}`}>
          {badge.label}
        </span>
      </div>
      <div className="mt-1 truncate text-xs text-gray-300">
        <span className="font-bold">{initiatorName}</span> → {targetName}
      </div>
    </div>
  )
}

// v0.34 §16: Active War 一覧の row (PlayRow の縮小版)
function WarRow({
  war,
  world,
  houses,
  onClick,
}: {
  war: War
  world: WorldState | null | undefined
  houses: Record<string, House>
  onClick: () => void
}) {
  const { t } = useTranslation()
  const resolveName = useEntityName()
  const resolveActorName = (actor: OrganizationRef | undefined): string => {
    if (!actor) return '—'
    if (actor.kind === 'polity') {
      return getPolityShortName(world, resolveName, actor.id)
    }
    return getHouseDisplayName(resolveName, houses[actor.id], actor.id)
  }
  const attackerName = resolveActorName(getWarPrimaryAttacker(war)?.actor)
  const defenderName = resolveActorName(getWarPrimaryDefender(war)?.actor)
  const scoreRounded = Math.round(war.warScore)

  return (
    <div
      className="cursor-pointer border-b border-gray-700/50 px-3 py-1.5 text-sm hover:bg-gray-700"
      onClick={onClick}
    >
      <div className="flex items-center gap-2">
        <span className="rounded bg-red-700 px-1.5 py-0.5 text-xs text-white">
          {t('sidebar.war_status.active')}
        </span>
      </div>
      <div className="mt-1 truncate text-xs text-gray-300">
        <span className="font-bold">{attackerName}</span> {'⚔'} {defenderName}
      </div>
      <div className="text-xs text-gray-400">
        {scoreRounded >= 0 ? '+' : ''}
        {scoreRounded} / {'±'}
        {war.targetWarScore}
      </div>
    </div>
  )
}

function WatchlistRow({
  name,
  type,
  eventCount,
  onRemove,
  onClick,
}: {
  name: string
  // null = ウォッチ対象が世界から消えた (終了した事業の整理など)。外せるように行は残す。
  type: WatchlistType | null
  eventCount: number
  onRemove: () => void
  onClick: () => void
}) {
  const { t } = useTranslation()
  const typeLabel = type ? t(`entity.${type}`, { ns: 'entities' }) : t('sidebar.watch_gone')

  return (
    <div
      className="group flex cursor-pointer items-center justify-between px-3 py-1.5 text-sm hover:bg-gray-700"
      onClick={onClick}
    >
      <div className="flex items-center gap-2 truncate">
        <span className="font-bold">{name}</span>
        <span className="rounded bg-gray-600 px-1.5 py-0.5 text-xs text-gray-200">{typeLabel}</span>
        {eventCount > 0 && (
          <span className="rounded bg-blue-700 px-1.5 py-0.5 text-xs text-white">{eventCount}</span>
        )}
      </div>
      <button
        className="ml-2 hidden text-gray-400 group-hover:block hover:text-red-400"
        onClick={(e) => {
          e.stopPropagation()
          onRemove()
        }}
        title="Remove from watchlist"
      >
        &times;
      </button>
    </div>
  )
}

// v0.55 市場一覧の row。地域名 + 高騰上位3種・下落上位3種の価格乖離チップ (一覧性のため、
//   資源が 21 種に増えたため全表示はやめ上位のみ)。乖離 = 現在価格 / 基本価格 - 1。
//   高騰 (▲) は琥珀、下落 (▼) は青。資源はアイコンが付かないため i18n 名称で表示する。
function MarketRow({
  stateRegion,
  worldState,
  isSelected,
  onClick,
}: {
  stateRegion: StateRegion
  worldState: WorldState | null
  isSelected: boolean
  onClick: () => void
}) {
  const { t } = useTranslation()
  const resolveName = useEntityName()
  const regionName = resolveName('state_region', stateRegion.nameKey, stateRegion.nameKey)

  // 取引データのある資源の乖離率を集計。RESOURCE_KINDS は sorted のため stable sort で順序も決定論的。
  const deviations = RESOURCE_KINDS.flatMap((resource) => {
    const ps = worldState?.marketResourcePrices[marketResourcePriceKey(stateRegion.id, resource)]
    if (!ps) return []
    const def = RESOURCE_PRICE_DEFINITIONS[resource]
    const deviationPct = (ps.lastPrice / def.basePrice - 1) * 100
    const shortage = ps.history[ps.history.length - 1]?.shortage ?? false
    return [{ resource, deviationPct, shortage }]
  })
  const risers = deviations
    .filter((d) => d.deviationPct > 0.5)
    .sort((a, b) => b.deviationPct - a.deviationPct)
    .slice(0, 3)
  const fallers = deviations
    .filter((d) => d.deviationPct < -0.5)
    .sort((a, b) => a.deviationPct - b.deviationPct)
    .slice(0, 3)

  const renderChip = (
    d: { resource: (typeof RESOURCE_KINDS)[number]; deviationPct: number; shortage: boolean },
    arrow: string,
    color: string,
  ) => (
    <span key={d.resource} className={color}>
      {arrow}
      {t(`detail.realEstate.resource_${d.resource}`, { defaultValue: d.resource })}{' '}
      {d.deviationPct >= 0 ? '+' : ''}
      {d.deviationPct.toFixed(0)}%{d.shortage && <span className="text-rose-400">⚠</span>}
    </span>
  )

  return (
    <div
      className={`cursor-pointer px-3 py-1.5 text-sm hover:bg-gray-700 ${
        isSelected ? 'bg-blue-700' : ''
      }`}
      onClick={onClick}
    >
      <div className="font-bold">{regionName}</div>
      {risers.length === 0 && fallers.length === 0 ? (
        <div className="mt-0.5 text-xs text-gray-600">—</div>
      ) : (
        <div className="mt-0.5 flex flex-wrap gap-x-2 gap-y-0.5 text-xs">
          {risers.map((d) => renderChip(d, '▲', 'text-amber-400'))}
          {fallers.map((d) => renderChip(d, '▼', 'text-sky-400'))}
        </div>
      )}
    </div>
  )
}

// v0.61 商会一覧の row。商会名・財庫・平滑利益・active 交易路数を表示する。
function MerchantRow({
  company,
  routeCount,
  isSelected,
  onClick,
}: {
  company: MerchantCompany
  routeCount: number
  isSelected: boolean
  onClick: () => void
}) {
  const { t } = useTranslation()
  const resolveName = useEntityName()
  const profit = company.smoothedProfit
  const profitColor =
    profit > 0.05 ? 'text-emerald-400' : profit < -0.05 ? 'text-rose-400' : 'text-gray-400'
  return (
    <div
      className={`cursor-pointer px-3 py-1.5 text-sm hover:bg-gray-700 ${
        isSelected ? 'bg-blue-700' : ''
      }`}
      onClick={onClick}
    >
      <div className="font-bold">{resolveName('house', company.nameKey, company.id)}</div>
      <div className="flex items-center gap-2 text-xs text-gray-300">
        <span>
          {t('detail.merchant.treasury')}: {formatAmount(company.treasury)}
        </span>
        <span className={profitColor}>
          {profit >= 0 ? '+' : ''}
          {profit.toFixed(1)}
        </span>
        <span className="text-gray-500">
          {t('detail.merchant.routes')}: {routeCount}
        </span>
      </div>
    </div>
  )
}

function topWindow(windows: DetailWindow[]): DetailWindow | undefined {
  return windows.length === 0 ? undefined : windows.reduce((a, b) => (a.zIndex >= b.zIndex ? a : b))
}

export function Sidebar() {
  const [expanded, setExpanded] = useState<Record<SectionKey, boolean>>({
    countries: true,
    houses: false,
    persons: false,
    factions: false,
    watchlist: false,
    plays: false,
    wars: false,
    markets: false,
    merchants: false,
  })
  const { t } = useTranslation()
  const resolveName = useEntityName()
  const toggleSection = (key: SectionKey) => setExpanded((prev) => ({ ...prev, [key]: !prev[key] }))

  const session = useSimulationStore((s) => s.session)
  const openDetailWindow = useSimulationStore((s) => s.openDetailWindow)
  const watchlist = useSimulationStore((s) => s.watchlist)
  const toggleWatchlist = useSimulationStore((s) => s.toggleWatchlist)

  // v0.69: 最前面の窓の種別と id だけを購読する。openWindows 全体を購読すると
  //   ウィンドウのドラッグ中 (mousemove ごと) にも一覧が再描画される。
  const focusedType = useSimulationStore((s) => topWindow(s.openWindows)?.entityType)
  const focusedId = useSimulationStore((s) => topWindow(s.openWindows)?.entityId)

  const eventHistory = session?.eventHistory ?? []

  const polities = session?.currentState.polities
  const houses = session?.currentState.houses
  const persons = session?.currentState.persons

  const {
    polityGroups,
    polityColorMap,
    polityMilitaryPowers,
    rulingHouses,
    landlessHouses,
    sortedPersons,
    factionEntries,
    activePlays,
    activeWars,
    stateRegions,
    merchantEntries,
    sectionCount,
  } = useSidebarData()

  const renderSectionBody = (key: SectionKey) => {
    if (key === 'countries') {
      const worldState: WorldState | null = session?.currentState ?? null
      return polityGroups.map((group) => (
        <div key={group.rank}>
          <div className="sticky top-0 z-10 border-b border-gray-700 bg-gray-900 px-3 py-1 text-xs font-bold text-gray-400">
            {formatPolityRank(group.rank)}{' '}
            <span className="font-normal text-gray-500">({group.polities.length})</span>
          </div>
          {group.polities.map((polity) => (
            <PolityRow
              key={polity.id}
              polity={polity}
              color={polityColorMap[polity.id] ?? '#888'}
              militaryPower={polityMilitaryPowers[polity.id] ?? 0}
              isSelected={focusedId === polity.id && focusedType === 'polity'}
              onClick={() => openDetailWindow('polity', polity.id)}
              worldState={worldState}
            />
          ))}
        </div>
      ))
    }
    if (key === 'houses') {
      return (
        [
          { key: 'ruling', label: '支配家', entries: rulingHouses },
          { key: 'landless', label: '無領家', entries: landlessHouses },
        ] as const
      ).map((section) => (
        <div key={section.key}>
          <div className="sticky top-0 z-10 border-b border-gray-700 bg-gray-900 px-3 py-1 text-xs font-bold text-gray-400">
            {section.label}{' '}
            <span className="font-normal text-gray-500">({section.entries.length})</span>
          </div>
          {section.entries.map(({ house, provinceCount }) => {
            const primaryPolityId = session?.currentState
              ? getHousePrimaryPolityId(session.currentState, house.id)
              : undefined
            return (
              <HouseRow
                key={house.id}
                house={house}
                polityName={
                  primaryPolityId
                    ? (() => {
                        const p = polities?.[primaryPolityId]
                        return p
                          ? getPolityShortName(session?.currentState, resolveName, primaryPolityId)
                          : ''
                      })()
                    : ''
                }
                polityColor={primaryPolityId ? (polityColorMap[primaryPolityId] ?? '#888') : '#888'}
                provinceCount={provinceCount}
                isSelected={focusedId === house.id && focusedType === 'house'}
                onClick={() => openDetailWindow('house', house.id)}
              />
            )
          })}
        </div>
      ))
    }
    if (key === 'persons') {
      return sortedPersons.map(({ person, score }) => (
        <PersonRow
          key={person.id}
          person={person}
          score={score}
          isSelected={focusedId === person.id && focusedType === 'person'}
          onClick={() => openDetailWindow('person', person.id)}
        />
      ))
    }
    if (key === 'factions') {
      if (factionEntries.length === 0) {
        return (
          <div className="px-3 py-2 text-xs text-gray-500">{t('sidebar.no_active_factions')}</div>
        )
      }
      return factionEntries.map(({ faction, leaderName, memberCount, tier }) => (
        <FactionRow
          key={faction.id}
          faction={faction}
          leaderName={leaderName}
          memberCount={memberCount}
          tier={tier}
          isSelected={focusedId === faction.id && focusedType === 'faction'}
          onClick={() => openDetailWindow('faction', faction.id)}
        />
      ))
    }
    if (key === 'plays') {
      if (activePlays.length === 0) {
        return <div className="px-3 py-2 text-xs text-gray-500">No active plays</div>
      }
      return activePlays.map((play) => (
        <PlayRow
          key={play.id}
          play={play}
          world={session?.currentState}
          onClick={() => openDetailWindow('diplomaticPlay', play.id)}
        />
      ))
    }
    if (key === 'wars') {
      if (activeWars.length === 0) {
        return <div className="px-3 py-2 text-xs text-gray-500">No active wars</div>
      }
      const housesMap = (session?.currentState.houses ?? {}) as Record<string, House>
      return activeWars.map((war) => (
        <WarRow
          key={war.id}
          war={war}
          world={session?.currentState}
          houses={housesMap}
          onClick={() => openDetailWindow('war', war.id)}
        />
      ))
    }
    if (key === 'markets') {
      const worldState: WorldState | null = session?.currentState ?? null
      if (stateRegions.length === 0) {
        return <div className="px-3 py-2 text-xs text-gray-500">{t('sidebar.no_markets')}</div>
      }
      return stateRegions.map((stateRegion) => (
        <MarketRow
          key={stateRegion.id}
          stateRegion={stateRegion}
          worldState={worldState}
          isSelected={focusedId === stateRegion.id && focusedType === 'market'}
          onClick={() => openDetailWindow('market', stateRegion.id)}
        />
      ))
    }
    if (key === 'merchants') {
      if (merchantEntries.length === 0) {
        return <div className="px-3 py-2 text-xs text-gray-500">{t('sidebar.no_merchants')}</div>
      }
      return merchantEntries.map(({ company, routeCount }) => (
        <MerchantRow
          key={company.id}
          company={company}
          routeCount={routeCount}
          isSelected={focusedId === company.id && focusedType === 'merchant_company'}
          onClick={() => openDetailWindow('merchant_company', company.id)}
        />
      ))
    }
    // watchlist
    if (watchlist.length === 0) {
      return <div className="px-3 py-2 text-xs text-gray-500">Watchlist is empty</div>
    }
    return watchlist.map((watchId) => {
      const state = session?.currentState
      const type = state ? inferWatchlistType(state, watchId) : null

      let name = watchId
      if (type === 'polity') {
        name = getPolityShortName(state, resolveName, watchId as PolityId)
      } else if (type === 'house') {
        const found = houses?.[watchId as HouseId]
        if (found) name = getHouseDisplayName(resolveName, found, found.nameKey)
      } else if (type === 'person') {
        const found = persons?.[watchId as PersonId]
        if (found) name = resolveName('person', found.nameKey, found.nameKey)
      } else if (type === 'project') {
        const found = state?.projects[watchId as ProjectId]
        if (found) name = `${t(`detail.project_kind.${found.kind}`)} (${watchId})`
      }

      const currentState = session?.currentState
      const eventCount = currentState
        ? getRecentEventCount(
            watchId,
            eventHistory,
            currentState.currentYear,
            currentState.currentWeekOfYear,
          )
        : 0

      return (
        <WatchlistRow
          key={watchId}
          name={name}
          type={type}
          eventCount={eventCount}
          onRemove={() => toggleWatchlist(watchId)}
          onClick={() => {
            if (type) openDetailWindow(type, watchId)
          }}
        />
      )
    })
  }

  return (
    <div className="flex h-full w-64 flex-col overflow-hidden bg-gray-800 text-white">
      <div className="flex-1 overflow-y-auto">
        {SECTION_KEYS.map((key) => {
          const isOpen = expanded[key]
          return (
            <div key={key} className="border-b border-gray-700">
              <button
                className="sticky top-0 z-20 flex w-full items-center justify-between bg-gray-900 px-3 py-1.5 text-left text-xs font-bold text-gray-200 hover:bg-gray-700"
                // 開いているセクションを統一した冷色アクセントの左罫で示す (閉=透明で位置を保つ)。
                style={{ borderLeft: `3px solid ${isOpen ? CHROME.accent : 'transparent'}` }}
                onClick={() => toggleSection(key)}
              >
                <span className="flex items-center gap-1.5">
                  <span
                    className="inline-block w-3"
                    style={{ color: isOpen ? CHROME.accent : '#6B7280' }}
                  >
                    {isOpen ? '▼' : '▶'}
                  </span>
                  <span>{t(`sidebar.${key}`)}</span>
                  <span className="font-normal text-gray-500">({sectionCount[key]})</span>
                </span>
              </button>
              {isOpen && <div>{renderSectionBody(key)}</div>}
            </div>
          )
        })}
      </div>
    </div>
  )
}
