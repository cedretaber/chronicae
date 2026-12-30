const POLITY_COLORS = [
  '#3b6ea8',
  '#a83b3b',
  '#3ba87a',
  '#a87e3b',
  '#7a3ba8',
  '#2e8b8b',
  '#b85c8a',
  '#6b8e23',
  '#cd6839',
  '#4682b4',
  '#8b4513',
  '#5f9ea0',
  '#d4a017',
  '#8a2be2',
  '#3cb371',
  '#c04040',
  '#4169e1',
  '#b8860b',
  '#6a5acd',
  '#2e8b57',
  '#d2691e',
  '#7b68ee',
  '#228b22',
  '#b22222',
  '#20b2aa',
]

const HOUSE_COLORS = [
  '#5d80c4',
  '#c45d5d',
  '#5dc497',
  '#c49a5d',
  '#9a5dc4',
  '#5dc4c4',
  '#c45d97',
  '#b1c45d',
  '#4a9ec4',
  '#c47a5d',
  '#5dc4b1',
  '#c4b15d',
  '#7a5dc4',
  '#5d97c4',
  '#c45d7a',
  '#97c45d',
  '#5d5dc4',
  '#c4975d',
  '#5dc45d',
  '#c45db1',
  '#5db1c4',
  '#b1c4a0',
  '#c46b5d',
  '#6bc45d',
  '#a05dc4',
]

// v0.69: 色は ID だけから決める。整列順の index で決めると、実体が増えるたびに (dh- は h- より
//   前、dp-10 は dp-2 より前に並ぶ) 既存の色がずれていた。連番を使い、実行中生成の dh-/dp- は
//   半周ずらして worldgen 生成分と重なりにくくする。
function stableColorMap(ids: string[], palette: string[]): Record<string, string> {
  const map: Record<string, string> = {}
  for (const id of ids) {
    const serial = Number(/\d+$/.exec(id)?.[0] ?? 0)
    const offset = id.startsWith('d') ? Math.floor(palette.length / 2) : 0
    const color = palette[(serial + offset) % palette.length]
    if (color !== undefined) map[id] = color
  }
  return map
}

export function buildPolityColorMap(polityIds: string[]): Record<string, string> {
  return stableColorMap(polityIds, POLITY_COLORS)
}

export function buildHouseColorMap(houseIds: string[]): Record<string, string> {
  return stableColorMap(houseIds, HOUSE_COLORS)
}

function clamp01(v: number): number {
  if (v < 0) return 0
  if (v > 1) return 1
  return v
}

export function unrestToColor(value: number): string {
  const v = clamp01(value)
  const sat = Math.round(20 + v * 70)
  const light = Math.round(70 - v * 35)
  return `hsl(0, ${sat}%, ${light}%)`
}
