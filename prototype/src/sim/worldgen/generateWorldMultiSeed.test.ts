import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { parse as parseYaml } from 'yaml'
import { defaultConfig } from '../config/defaultConfig'
import { createNamePoolService } from '../namegen/namePoolService'
import type { NamePoolData } from '../namegen/namePoolTypes'
import { getPolityLeader } from '../selectors/officeSelectors'
import { collectIntegrityErrors } from '../tick/integritySystem'
import type { WorldState } from '../types/world'
import { generateWorld } from './generateWorld'
import type { WorldPresetName } from './worldPresets'

// v0.69: 世界生成だけを多 seed で検査する。標準ゲートは tiny しか回さないため、複数王国の preset で
//   だけ起きる生成バグ (王国の ID ずれ・孤立州・州の無い家) はここで検出する。
//   CLI / UI と同じ世界になるよう、namePoolService も渡す。
const namePoolService = createNamePoolService(
  parseYaml(
    readFileSync(fileURLToPath(new URL('../namegen/namePools.yaml', import.meta.url)), 'utf8'),
  ) as NamePoolData,
)

function range(count: number): string[] {
  return Array.from({ length: count }, (_, i) => `s${i}`)
}

// 末尾に個別指定した seed は、v0.69 の修正前に不正な世界になっていたもの。
//   small s142 / standard s25: 州の無い家、standard s1: 座標の重なりによる孤立州。
const CASES: { preset: WorldPresetName; seeds: string[] }[] = [
  { preset: 'tiny', seeds: range(30) },
  { preset: 'small', seeds: [...range(8), 's142'] },
  { preset: 'standard', seeds: ['s1', 's25'] },
]

function countReachableProvinces(world: WorldState): number {
  const first = Object.values(world.provinces)[0]!
  const seen = new Set([first.id])
  const queue = [first.id]
  for (let id = queue.pop(); id !== undefined; id = queue.pop()) {
    for (const neighborId of world.provinces[id]!.neighbors) {
      if (seen.has(neighborId)) continue
      seen.add(neighborId)
      queue.push(neighborId)
    }
  }
  return seen.size
}

describe('generateWorld (multi-seed)', () => {
  for (const { preset, seeds } of CASES) {
    it(`${preset}: 全 seed で整合した世界を生成する`, { timeout: 60_000 }, () => {
      for (const seed of seeds) {
        const { world } = generateWorld(seed, preset, namePoolService, defaultConfig)

        expect(
          collectIntegrityErrors(world, { config: defaultConfig }).map((e) => e.message),
          `${preset}/${seed}`,
        ).toEqual([])
        expect(countReachableProvinces(world), `${preset}/${seed}: 到達できる州の数`).toBe(
          Object.keys(world.provinces).length,
        )

        for (const polity of Object.values(world.polities)) {
          if (polity.rank !== 2) continue
          const leaderId = getPolityLeader(world, polity.id)
          expect(leaderId, `${preset}/${seed}: 王国 ${polity.id} の leader`).toBeDefined()
          // 他王国の人物が就いていないことも確認する
          expect(world.persons[leaderId!]?.houseId).toBe(polity.ownerHouseId)
        }
      }
    })
  }
})
