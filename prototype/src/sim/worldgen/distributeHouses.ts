import type { RngState } from '../rng/rng'
import type { ProvinceId, HouseId, PolityId } from '../types/ids'
import type { Province } from '../types/province'
import { createHouseId } from '../types/ids'
import { shuffle, randomInt } from '../rng/rng'

export function distributeHouses(
  provinces: Province[],
  assignments: Map<ProvinceId, PolityId>,
  // v0.69: 王国 k 番の実 PolityId (distributePolities と同じ並び)
  polityIds: readonly PolityId[],
  housesPerPolity: number,
  rng: RngState,
): {
  houseProvinces: Map<HouseId, ProvinceId[]>
  housePolity: Map<HouseId, PolityId>
  rng: RngState
} {
  const houseProvinces = new Map<HouseId, ProvinceId[]>()
  const housePolity = new Map<HouseId, PolityId>()

  for (const [polityIndex, polityId] of polityIds.entries()) {
    const polityProvinces = provinces
      .filter((p) => assignments.get(p.id) === polityId)
      .map((p) => p.id)

    let remainingProvinces = [...polityProvinces]

    // v0.69: 領域の州数を超える家は作らない。州の無い家は本拠と首都を持てず、契約 0 の Polity に
    //   なって整合性違反を起こす。HouseId は王国ごとに housesPerPolity 個の枠を取ったままにし、
    //   末尾 (= 伯) から欠番にするので、宗主となる王・公が先に欠けることはない。
    const houseCount = Math.min(housesPerPolity, polityProvinces.length)

    for (let houseIndex = 0; houseIndex < houseCount; houseIndex++) {
      const houseId = createHouseId('h', polityIndex * housesPerPolity + houseIndex)
      housePolity.set(houseId, polityId)
      const total = remainingProvinces.length

      let count: number
      if (houseIndex === 0) {
        const { value: fracValue, rng: fracRng } = randomInt(rng, 25, 35)
        count = Math.max(1, Math.floor(total * (fracValue / 100)))
        rng = fracRng
      } else if (houseIndex < houseCount - 1) {
        if (houseIndex <= 2) {
          const { value: fracValue, rng: fracRng } = randomInt(rng, 15, 25)
          count = Math.max(1, Math.floor(total * (fracValue / 100)))
          rng = fracRng
        } else {
          count = Math.ceil(total / (houseCount - houseIndex))
        }
      } else {
        count = total
      }
      const remainingHousesAfter = houseCount - houseIndex - 1
      if (remainingHousesAfter > 0 && total > remainingHousesAfter) {
        count = Math.min(count, total - remainingHousesAfter)
      }

      let shuffledProvinces: ProvinceId[]
      if (remainingProvinces.length > 1) {
        const result = shuffle(rng, remainingProvinces)
        shuffledProvinces = result.value
        rng = result.rng
      } else {
        shuffledProvinces = [...remainingProvinces]
      }

      const assigned = shuffledProvinces.slice(0, count)
      houseProvinces.set(houseId, assigned)
      remainingProvinces = shuffledProvinces.slice(count)
    }
  }

  return { houseProvinces, housePolity, rng }
}
