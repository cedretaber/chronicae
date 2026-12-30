import { clamp } from '../utils/math'
import type { TickContext } from './context'
import type { WorldState } from '../types/world'
import type { PopGroupId, ProvinceId, HoldingId } from '../types/ids'
import type { PopGroup } from '../types/popGroup'
import {
  getProvincePopulationPressure,
  getHoldingEmployedPopSizeByType,
  getHoldingTotalPopSize,
} from '../selectors/popSelectors'
import { addToOrCreatePopGroupMut, removePopGroupMut } from '../mutations/popMutations'
import { createMonthlyPopChangeSnapshot, accrueNaturalPopChangeMut } from './popChangeSnapshot'
import { isEmployed } from '../types/workplaceRef'

// v0.55 POP 再設計: 旧 minSize 底上げ (就業 POP を minPopSizeByClass へ無条件で水増し) は撤廃した。
//   雇用 capacity を持たない class (upper) を per-group に minSize へ底上げすると、その超過分が
//   employmentRebalanceSystem 経由で未就業へ流れ、未就業が無制限に蓄積する人口生成ポンプになっていた
//   (旧雇用システムの遺物バグ)。マルサス的モデルでは人口は食料 carrying capacity に縛られるため、
//   人為的な下限底上げは不要。
// v0.69: epsilon 以下の POP は捨てずに、同じ holding の同職種 POP へ合流させる。満員の職場の自然増は
//   毎月ごく小さな失業 POP として切り出されるため、削除していると人口と money が漏れ続けていた。
//   定員超過分は翌月の employmentRebalanceSystem が再び切り出し、epsilon を超えた時点で失業 POP として残る。
//   合流先が無いときだけ削除する。
function findSliverMergeTarget(
  ws: WorldState,
  sliver: PopGroup,
  epsilon: number,
): PopGroup | undefined {
  // 最大の POP を選ぶ (welfare/attitude の希釈が最小)。同サイズは id 昇順。
  let best: PopGroup | undefined
  for (const id of ws.popIndex.byHolding[sliver.holdingId] ?? []) {
    const pop = ws.popGroups[id]
    if (!pop || pop.id === sliver.id || pop.popType !== sliver.popType) continue
    if (pop.size <= epsilon) continue
    if (!best || pop.size > best.size || (pop.size === best.size && pop.id < best.id)) best = pop
  }
  return best
}

export function normalizePopSizes(ctx: TickContext): TickContext {
  const epsilon = ctx.config.popSizeEpsilon
  let changed = false

  for (const popGroupId of Object.keys(ctx.state.popGroups).sort()) {
    const pop = ctx.state.popGroups[popGroupId as PopGroupId]
    if (!pop) continue
    if (pop.size <= epsilon) {
      changed = true
      break
    }
  }

  if (!changed) return ctx

  const ws: WorldState = {
    ...ctx.state,
    popGroups: { ...ctx.state.popGroups },
    popIndex: { byHolding: { ...ctx.state.popIndex.byHolding } },
  }

  const toRemove: PopGroupId[] = []
  for (const popGroupId of Object.keys(ws.popGroups).sort() as PopGroupId[]) {
    const pop = ws.popGroups[popGroupId]
    if (!pop) continue
    if (pop.size <= epsilon) toRemove.push(pop.id)
  }

  for (const popId of toRemove) {
    const sliver = ws.popGroups[popId]
    if (!sliver) continue
    const target = findSliverMergeTarget(ws, sliver, epsilon)
    if (target) {
      addToOrCreatePopGroupMut(ws, {
        holdingId: target.holdingId,
        class: target.class,
        popType: target.popType,
        employerId: target.employerId,
        size: sliver.size,
        inheritFrom: sliver,
      })
    }
    removePopGroupMut(ws, popId)
  }

  return { ...ctx, state: ws }
}

export function runPopSystem(ctx: TickContext): TickContext {
  const ws: WorldState = {
    ...ctx.state,
    popGroups: { ...ctx.state.popGroups },
    popIndex: { byHolding: { ...ctx.state.popIndex.byHolding } },
    nextPopGroupId: ctx.state.nextPopGroupId,
  }

  // v0.59: 月次「人口変動」read-model を月初 (PopSystem は月次の最初の人口システム) にリセット生成する。
  //   以降の自然増減をここで、crisis 死を CrisisSystem が、移住を PopMigrationSystem が in-place 累積。
  ws.monthlyPopChange = createMonthlyPopChangeSnapshot(ws.absoluteWeek)

  // Snapshot POP IDs before loop (決定論的反復順)。v0.55: overflow による新規 POP 生成は廃止。
  const popIdSnapshot = Object.keys(ws.popGroups).sort() as PopGroupId[]

  // Pre-compute pressure per province
  const pressureByProvince = new Map<string, number>()
  for (const provinceId of Object.keys(ws.provinces).sort()) {
    pressureByProvince.set(
      provinceId,
      getProvincePopulationPressure(ws, ctx.config, provinceId as ProvinceId),
    )
  }

  // v0.57 §雇用細分化: holding 単位の治安 unrest 低減を事前計算。
  //   治安力 = (employed soldiers + ministeriales) / total pop。兵士・家士が多いほど unrest を下げる。
  const securityUnrestReductionByHolding = new Map<string, number>()
  for (const holdingId of Object.keys(ws.holdings).sort()) {
    const hid = holdingId as HoldingId
    const total = getHoldingTotalPopSize(ws, hid)
    if (total <= 0) continue
    const securityPop =
      getHoldingEmployedPopSizeByType(ws, hid, 'soldiers') +
      getHoldingEmployedPopSizeByType(ws, hid, 'ministeriales')
    const coverage = securityPop / total
    const reduction =
      ctx.config.securityUnrestReductionAtFull *
      clamp(coverage / ctx.config.securityFullCoverageRatio, 0, 1)
    if (reduction > 0) securityUnrestReductionByHolding.set(holdingId, reduction)
  }

  for (const popGroupId of popIdSnapshot) {
    const pop = ws.popGroups[popGroupId]
    if (!pop) continue

    const holding = ws.holdings[pop.holdingId]
    if (!holding) continue

    const pressure = pressureByProvince.get(holding.provinceId) ?? 0

    // 1. Population growth
    const growthFactor = clamp(1 - pressure * pressure, -0.5, 1.0)
    const baseGrowth = ctx.config.baseMonthlyGrowthByClass[pop.class]
    // v0.58: 成長は welfare(needSatisfaction) で増減。形は維持 (clamp(0.5 + x, 0.5, 1.5))。
    const welfareFactor = clamp(0.5 + pop.needSatisfaction / 100, 0.5, 1.5)
    const unrestFactor = clamp(1 - pop.unrest / 150, 0.3, 1)

    const employmentGrowthModifier: number = isEmployed(pop)
      ? 1
      : ctx.config.unemployedGrowthModifierByClass[pop.class]

    const delta =
      pop.size * baseGrowth * growthFactor * welfareFactor * unrestFactor * employmentGrowthModifier

    // 2. Apply growth (v0.55 POP 再設計)
    //   成長は food carrying capacity の growthFactor (pressure) で頭打ちにする。
    //   旧「就業POPを職capacityへ近づけ超過分を新unemployedへ overflow」する人口=職スロット結合は
    //   除去 (旧雇用システムの遺物)。employed が職capacityを超えた分は直後の
    //   employmentRebalanceSystem (Phase1 強制失業) が派生処理する。
    let newSize: number
    if (delta <= 0) {
      newSize = Math.max(0, pop.size + delta)
    } else {
      newSize = pop.size + delta
    }

    // 3. Population pressure effect (v0.58: welfare 減は needSatisfaction が消費で決まるためここでは
    //    直接いじらず、pressure の unrest 項のみ残す)。
    let newUnrest = pop.unrest

    if (pressure > ctx.config.populationPressureThreshold) {
      const excess = pressure - ctx.config.populationPressureThreshold
      newUnrest = pop.unrest + excess * ctx.config.populationPressureUnrestGain
    }

    // 4. Poverty effect (v0.58: welfare 指標を needSatisfaction で判定)
    if (pop.needSatisfaction < ctx.config.povertyNeedSatisfactionThreshold) {
      newUnrest +=
        (ctx.config.povertyNeedSatisfactionThreshold - pop.needSatisfaction) *
        ctx.config.povertyUnrestGain
    }

    // 5. Prosperity effect (v0.58: needSatisfaction で判定)
    if (pop.needSatisfaction > ctx.config.prosperityNeedSatisfactionThreshold) {
      newUnrest -=
        (pop.needSatisfaction - ctx.config.prosperityNeedSatisfactionThreshold) *
        ctx.config.prosperityUnrestReduction
    }

    // 5.5. Natural unrest decay
    newUnrest *= 1 - ctx.config.unrestNaturalDecayRate

    // 5.6. v0.57 §雇用細分化: 治安 (兵士・家士) による unrest 低減。
    newUnrest -= securityUnrestReductionByHolding.get(pop.holdingId) ?? 0

    // 6. Unemployed POP penalties (v0.58: wealth decay は撤去。失業困窮は賃金ゼロ→money 枯渇→
    //    needSatisfaction 低下で自然表現される)。unrest 加算は残す。
    if (!isEmployed(pop)) {
      newUnrest += ctx.config.unemployedUnrestGainByClass[pop.class]
    }

    // 7. Clamp (v0.55 POP 再設計: 就業 POP の minSize 底上げは撤廃。人口は food CC に縛られる)
    const finalSize = Math.max(0, newSize)
    const finalUnrest = clamp(newUnrest, 0, 100)

    // v0.58: money は extensive。死亡 (size 減) は per-capita 保存のため比例 burn、
    //   出生 (size 増) は money 据え置き (per-capita 希釈・相続なし)。
    const newMoney =
      finalSize < pop.size && pop.size > 0 ? pop.money * (finalSize / pop.size) : pop.money

    ws.popGroups[pop.id] = {
      ...pop,
      size: finalSize,
      money: newMoney,
      unrest: finalUnrest,
    }

    // v0.59: 自然増減を read-model に累積 (正=出生超過, 負=自然死超過)。
    accrueNaturalPopChangeMut(
      ws,
      pop.holdingId,
      pop.class,
      pop.popType,
      pop.employerId,
      finalSize - pop.size,
    )
  }

  return { ...ctx, state: ws }
}
