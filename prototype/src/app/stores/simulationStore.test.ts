import { describe, it, expect, vi } from 'vitest'
import { useSimulationStore } from './simulationStore'
import { generateWorld } from '@sim/worldgen/generateWorld'

// Node には IndexedDB が無いため Chronicle store は空実装に差し替える。
vi.mock('@/app/chronicle/indexedDbChronicleStore', () => ({
  createIndexedDbChronicleStore: () => ({
    append: () => {},
    flush: () => Promise.resolve(),
    clear: () => Promise.resolve(),
    queryByEntity: () => Promise.resolve([]),
    queryAll: () => Promise.resolve([]),
    dispose: () => {},
  }),
}))
vi.mock('@sim/worldgen/generateWorld', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@sim/worldgen/generateWorld')>()
  return { generateWorld: vi.fn(actual.generateWorld) }
})

function dirtyUiState(): void {
  const s = useSimulationStore.getState()
  s.openDetailWindow('person', 'pe-1')
  s.toggleWatchlist('pe-1')
  s.openFamilyTree('h-0' as never)
  s.openFactionTree('fa-0' as never)
}

function expectCleanUiState(): void {
  const s = useSimulationStore.getState()
  expect(s.openWindows).toEqual([])
  expect(s.watchlist).toEqual([])
  expect(s.familyTreeHouseId).toBeNull()
  expect(s.factionTreeFactionId).toBeNull()
}

describe('simulationStore の世界生成とリセット (v0.69)', () => {
  it('generateNewWorld は旧世界の窓・ウォッチ・系図を持ち越さない', () => {
    dirtyUiState()
    useSimulationStore.getState().generateNewWorld('1')
    expectCleanUiState()
  })

  it('resetWorld も同様に初期化する', () => {
    dirtyUiState()
    useSimulationStore.getState().resetWorld()
    expectCleanUiState()
  })

  it('resetWorld は生成時の preset とパネルの config を引き継ぐ', () => {
    useSimulationStore.getState().setConfig({ goalReviewIntervalWeeks: 96 })
    useSimulationStore.getState().generateNewWorld('2', 'small')
    useSimulationStore.getState().resetWorld()
    const [seed, preset, , config] = vi.mocked(generateWorld).mock.lastCall ?? []
    expect(seed).toBe('2')
    expect(preset).toBe('small')
    expect(config?.goalReviewIntervalWeeks).toBe(96)
  })
})
