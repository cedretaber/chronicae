import type { WorldState } from '../types/world'
import type { SimulationConfig } from '../config/defaultConfig'
import type { HoldingId, ProductionRecipeId } from '../types/ids'
import type { RealEstateAsset, RealEstateKind } from '../types/realEstateAsset'
import type { ResourceKind } from '../types/resource'
import type { InputCategory } from '../types/inputCategory'
import { INPUT_CATEGORY_CONTRIBUTIONS } from '../types/inputCategory'
import type { PopType } from '../types/popGroup'
import { getPopStratum } from '../types/popGroup'
import { REAL_ESTATE_DEFINITIONS } from '../config/realEstateDefinitions'
import {
  PRODUCTION_RECIPE_DEFINITIONS,
  RECIPE_LABOR_PROFILES,
} from '../config/productionRecipeDefinitions'
import type { RecipeLaborDemand } from '../config/productionRecipeDefinitions'
import { RESOURCE_PRICE_DEFINITIONS } from '../config/resourceEconomyDefinitions'
import { getHoldingFacilityEmployedPopSize, getHoldingClassCapacity } from './popSelectors'
import { getProvinceOutputTraitMultiplier } from './terrainTraitSelectors'
import { resolveCategoryShares } from './resourceChoiceSelectors'
import { clamp } from '../utils/math'

// v0.54 §9 規模の経済: 同 asset 内で同 recipe を多く採用するほど slot あたり生産性が上がる。
function getRecipeScaleMultiplier(
  slotCountForRecipe: number,
  totalSlots: number,
  maxMultiplierAtFullSlots: number,
): number {
  if (slotCountForRecipe <= 0) return 0
  if (totalSlots <= 1) return 1.0
  const scaleBonusAtFull = maxMultiplierAtFullSlots - 1.0
  return 1.0 + scaleBonusAtFull * ((slotCountForRecipe - 1) / (totalSlots - 1))
}

// v0.54 §12.3 polityControlModifier: control 0 でも min、control 100 で 1.0。
function computePolityControlModifier(polityControl: number, config: SimulationConfig): number {
  const min = config.resourceEconomyControlModifierMin
  return clamp(min + (polityControl / 100) * (1 - min), min, 1.0)
}

// v0.54 §11.4 staffingFulfillment: 施設を運用する人員の充足率 proxy。
//   degeneration-avoidance pass では holding-level の class 別 employed/capacity を proxy とする (§11.4 簡易案)。
function computeStaffingFulfillment(used: number, capacity: number): number {
  if (capacity <= 0) return 1.0
  return clamp(used / capacity, 0, 1)
}

// v0.54 §11.2 生産施設 modifier。
//   facilityModifier = 1.0 + Σ bonusPerLevel * level * conditionFactor * staffingFulfillment。
//   施設ボーナス部分だけを condition/staffing で減衰させ、基礎生産性 (1.0) には掛けない (§11.2)。
//   staffingFulfillment は asset の主要雇用 class の holding-level 充足率 proxy (§11.4 簡易案)。
function computeProductionFacilityModifier(
  state: WorldState,
  config: SimulationConfig,
  asset: RealEstateAsset,
): number {
  const def = REAL_ESTATE_DEFINITIONS[asset.realEstateKind]
  const primaryPopType = def.employmentSlots[0]?.popType
  const primaryClass = primaryPopType ? getPopStratum(primaryPopType) : undefined
  const modDefs = config.realEstateProductionFacilityModifiers[asset.realEstateKind]
  if (modDefs.length === 0) return 1.0

  // 主要雇用 class の holding-level staffing proxy (§11.4)。
  let staffing = 1.0
  if (primaryClass) {
    // v0.69: class 容量は asset + improvement のみなので、分子も同じ母集団に揃える (商会・兵舎を除く)。
    const used = getHoldingFacilityEmployedPopSize(state, asset.holdingId, primaryClass)
    const capacity = getHoldingClassCapacity(state, config, asset.holdingId, primaryClass)
    staffing = computeStaffingFulfillment(used, capacity)
  }

  const improvementIds = state.holdingImprovementIndex.byHolding[asset.holdingId as string] ?? []
  let modifier = 1.0
  for (const modDef of modDefs) {
    for (const impId of improvementIds) {
      const imp = state.holdingImprovements[impId]
      if (!imp || imp.kind !== modDef.improvementKind) continue
      const conditionFactor = imp.condition / 100 // §11.3 linear
      modifier += modDef.bonusPerLevel * imp.level * conditionFactor * staffing
    }
  }
  return modifier
}

// v0.69: その asset を employerId に持つ POP の size を PopType 別に集計する。
//   旧実装は holding の雇用 POP を職種比で全 asset へ按分しており、隣の鉱山・兵舎・商会の労働者が農場の
//   労働に混ざっていた。v0.63 で POP は雇用主ごとに分かれているので、紐付きをそのまま使う。
//   労働量・職種比・賃金はすべてこの集計から出す (3 つの母集団を一致させる)。
function getAssetBoundSizeByPopType(
  state: WorldState,
  asset: RealEstateAsset,
): Map<PopType, number> {
  const sizeByType = new Map<PopType, number>()
  for (const pid of state.popIndex.byHolding[asset.holdingId] ?? []) {
    const p = state.popGroups[pid]
    if (!p || p.size <= 0) continue
    if (p.employerId?.kind !== 'asset' || p.employerId.id !== asset.id) continue
    sizeByType.set(p.popType, (sizeByType.get(p.popType) ?? 0) + p.size)
  }
  return sizeByType
}

// v0.54 §10.2 / v0.69: 各 asset の投入労働 = その asset に雇われている POP の size 合計。
//   Σ allocatedLabor == asset に紐付く POP の総 size (labor conservation)。施設・商会・兵舎の労働と
//   失業者は生産に入らない。労働者 0 の asset は 0。RNG 非消費・純関数。
export function computeAllocatedLaborByAsset(
  state: WorldState,
  assets: RealEstateAsset[],
): Map<string, number> {
  const result = new Map<string, number>()
  for (const asset of assets) {
    let labor = 0
    for (const size of getAssetBoundSizeByPopType(state, asset).values()) labor += size
    result.set(asset.id, labor)
  }
  return result
}

// v0.54 §12.1: asset の recipe ごとの potential 産出/投入を計算する (市場 clearing 前の潜在値)。
//   recipeLabor = allocatedLabor * (slotCount / totalSlots)。recipeSlots は sorted key 順 (determinism)。
//   ResourceEconomySystem (市場 clearing) と fallback selector (potential×basePrice) の双方が使う。
// §6.3: input category を ResourceKind buyOrders へ解決した結果 (category-Liebig / pro-rate 用)。
export type ResolvedInputCategory = {
  category: InputCategory
  desiredAmount: number // amountPerOutput × potential (category value 単位)
  resources: { resource: ResourceKind; buyOrders: number; share: number }[]
}

export type AssetRecipePotential = {
  recipeId: ProductionRecipeId
  slotCount: number
  recipeLabor: number
  potentialOutputs: Partial<Record<ResourceKind, number>>
  // category 解決後の resource 別 buyOrders 合算 (demand 集計 / fallback 評価用)。
  potentialInputs: Partial<Record<ResourceKind, number>>
  // category 単位の解決内訳 (§12.4 Liebig / §12.5 pro-rate 用)。
  inputCategories: ResolvedInputCategory[]
}

const basePriceLookup = (r: ResourceKind): number => RESOURCE_PRICE_DEFINITIONS[r].basePrice

// §14.3 / v0.69: asset の実 PopType 構成 (actualShare_t) = その asset に雇われている POP の size 比。
//   労働者がいなければ空 (生産も賃金も発生しない)。
export function computeAssetPopTypeShares(
  state: WorldState,
  asset: RealEstateAsset,
): Partial<Record<PopType, number>> {
  const sizeByType = getAssetBoundSizeByPopType(state, asset)
  let total = 0
  for (const size of sizeByType.values()) total += size
  const shares: Partial<Record<PopType, number>> = {}
  if (total <= 0) return shares
  for (const [t, size] of sizeByType) shares[t] = size / total
  return shares
}

// v0.57 §雇用細分化: 実 PopType 構成から生産効果を算出する。
//   effectiveLaborMult = Σ_t actualShare_t × directOutputPower_t
//     (熟練=1.5 で産出増、書記/治安役=0 で直接産出なし)。
//   throughputMult = 1 + Σ_throughput (throughputBonus × coverage)、coverage = min(actual/ideal, 1)。
//     書記が揃うほど「同原材料で産出が増える」(入力据え置き・産出のみ乗算)。
//   ハード枠が構成を強制するため旧 soft fulfillment (floor) は撤去。
export function computeLaborProduction(
  profile: RecipeLaborDemand[],
  actualShares: Partial<Record<PopType, number>>,
): { effectiveLaborMult: number; throughputMult: number } {
  if (profile.length === 0) return { effectiveLaborMult: 1, throughputMult: 1 }
  let totalIdeal = 0
  for (const d of profile) totalIdeal += d.idealWeight
  let effectiveLaborMult = 0
  let throughputBonus = 0
  for (const d of profile) {
    const actual = actualShares[d.popType] ?? 0
    effectiveLaborMult += actual * (d.directOutputPower ?? 1)
    if (d.throughputBonus) {
      const idealShare = totalIdeal > 0 ? d.idealWeight / totalIdeal : 0
      const coverage = idealShare > 0 ? Math.min(actual / idealShare, 1) : 0
      throughputBonus += d.throughputBonus * coverage
    }
  }
  return { effectiveLaborMult, throughputMult: 1 + throughputBonus }
}

export type AssetRecipeContext = {
  totalSlots: number
  controlMod: number
  facilityMod: number
  allocatedLabor: number
  actualPopTypeShares: Partial<Record<PopType, number>>
  beta: number
  priceLookup: (resource: ResourceKind) => number
  traitMultByResource: Partial<Record<ResourceKind, number>>
  laborByRecipe: Map<string, { effectiveLaborMult: number; throughputMult: number }>
}

export function buildAssetRecipeContext(
  state: WorldState,
  config: SimulationConfig,
  asset: RealEstateAsset,
  allocatedLabor: number,
  priceLookup: (resource: ResourceKind) => number = basePriceLookup,
  allowedRecipeIds?: readonly ProductionRecipeId[],
): AssetRecipeContext | null {
  const holding = state.holdings[asset.holdingId]
  if (!holding) return null
  const controlMod = computePolityControlModifier(holding.polityControl, config)
  const facilityMod = computeProductionFacilityModifier(state, config, asset)
  const actualPopTypeShares = computeAssetPopTypeShares(state, asset)

  const traitMultByResource: Partial<Record<ResourceKind, number>> = {}
  const laborByRecipe = new Map<string, { effectiveLaborMult: number; throughputMult: number }>()

  const recipeIdsToCache =
    allowedRecipeIds ?? (Object.keys(asset.recipeSlots) as ProductionRecipeId[])
  for (const recipeId of recipeIdsToCache) {
    if (!laborByRecipe.has(recipeId)) {
      const profile = RECIPE_LABOR_PROFILES[recipeId] ?? []
      laborByRecipe.set(recipeId, computeLaborProduction(profile, actualPopTypeShares))
    }
    const recipe = PRODUCTION_RECIPE_DEFINITIONS[recipeId]
    if (!recipe) continue
    const isRawRecipe = !recipe.inputs || recipe.inputs.length === 0
    if (isRawRecipe) {
      for (const o of recipe.outputs) {
        if (traitMultByResource[o.resource] === undefined) {
          traitMultByResource[o.resource] = getProvinceOutputTraitMultiplier(
            state,
            config,
            asset.holdingId,
            o.resource,
          )
        }
      }
    }
  }

  return {
    totalSlots: config.realEstateRecipeSlotCount,
    controlMod,
    facilityMod,
    allocatedLabor,
    actualPopTypeShares,
    beta: config.inputResourceChoiceBeta,
    priceLookup,
    traitMultByResource,
    laborByRecipe,
  }
}

export function computeAssetRecipePotentialsFromContext(
  recipeCtx: AssetRecipeContext,
  recipeSlots: Partial<Record<ProductionRecipeId, number>>,
): AssetRecipePotential[] {
  const { totalSlots, controlMod, facilityMod, allocatedLabor, beta, priceLookup } = recipeCtx
  const results: AssetRecipePotential[] = []
  const recipeIds = (Object.keys(recipeSlots) as ProductionRecipeId[]).sort()
  for (const recipeId of recipeIds) {
    const slotCount = recipeSlots[recipeId]
    if (slotCount === undefined || slotCount <= 0) continue
    const recipe = PRODUCTION_RECIPE_DEFINITIONS[recipeId]
    if (!recipe) continue

    const recipeLabor = allocatedLabor * (slotCount / totalSlots)
    const scaleMult = getRecipeScaleMultiplier(
      slotCount,
      totalSlots,
      recipe.scaleEconomy?.maxMultiplierAtFullSlots ?? 1.0,
    )
    const labor = recipeCtx.laborByRecipe.get(recipeId) ?? {
      effectiveLaborMult: 1,
      throughputMult: 1,
    }
    const basePotential =
      recipeLabor *
      labor.effectiveLaborMult *
      recipe.baseOutputPerLabor *
      scaleMult *
      facilityMod *
      controlMod
    const potential = basePotential * labor.throughputMult

    const isRawRecipe = !recipe.inputs || recipe.inputs.length === 0
    const potentialOutputs: Partial<Record<ResourceKind, number>> = {}
    for (const o of recipe.outputs) {
      const traitMult = isRawRecipe ? (recipeCtx.traitMultByResource[o.resource] ?? 1.0) : 1.0
      potentialOutputs[o.resource] =
        (potentialOutputs[o.resource] ?? 0) + potential * o.amount * traitMult
    }

    const potentialInputs: Partial<Record<ResourceKind, number>> = {}
    const inputCategories: ResolvedInputCategory[] = []
    if (recipe.inputs) {
      for (const req of recipe.inputs) {
        const desiredAmount = req.amountPerOutput * basePotential
        const contributions = INPUT_CATEGORY_CONTRIBUTIONS[req.category]
        const shares = resolveCategoryShares(contributions, priceLookup, beta)
        const resources: { resource: ResourceKind; buyOrders: number; share: number }[] = []
        for (const s of shares) {
          const buyOrders = (s.share * desiredAmount) / s.contributionValue
          potentialInputs[s.resource] = (potentialInputs[s.resource] ?? 0) + buyOrders
          resources.push({ resource: s.resource, buyOrders, share: s.share })
        }
        inputCategories.push({ category: req.category, desiredAmount, resources })
      }
    }
    results.push({
      recipeId,
      slotCount,
      recipeLabor,
      potentialOutputs,
      potentialInputs,
      inputCategories,
    })
  }
  return results
}

export function computeAssetRecipePotentials(
  state: WorldState,
  config: SimulationConfig,
  asset: RealEstateAsset,
  allocatedLabor: number,
  priceLookup: (resource: ResourceKind) => number = basePriceLookup,
): AssetRecipePotential[] {
  const recipeCtx = buildAssetRecipeContext(state, config, asset, allocatedLabor, priceLookup)
  if (!recipeCtx) return []
  return computeAssetRecipePotentialsFromContext(recipeCtx, asset.recipeSlots)
}

// v0.59 追補③: holding が生産しうる ResourceKind を asset 種別ごとに静的列挙する。
//   realEstateAssetIndex.byHolding → asset.recipeSlots → recipe.outputs[].resource を集約。
//   実雇用/市場に依存しない決定的な「この holding の farm は穀物を生産しうる」マップ。RNG 非消費。
export function getHoldingProducedResourcesByAssetKind(
  state: WorldState,
  holdingId: HoldingId,
): Map<RealEstateKind, Set<ResourceKind>> {
  const result = new Map<RealEstateKind, Set<ResourceKind>>()
  const assetIds = state.realEstateAssetIndex.byHolding[holdingId as string] ?? []
  for (const assetId of assetIds) {
    const asset = state.realEstateAssets[assetId]
    if (!asset) continue
    let set = result.get(asset.realEstateKind)
    if (!set) {
      set = new Set<ResourceKind>()
      result.set(asset.realEstateKind, set)
    }
    for (const recipeId of Object.keys(asset.recipeSlots) as ProductionRecipeId[]) {
      const slot = asset.recipeSlots[recipeId]
      if (slot === undefined || slot <= 0) continue
      const recipe = PRODUCTION_RECIPE_DEFINITIONS[recipeId]
      if (!recipe) continue
      for (const o of recipe.outputs) set.add(o.resource)
    }
  }
  return result
}
