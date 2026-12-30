import { describe, it, expect } from 'vitest'
import { readFileSync, readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import YAML from 'yaml'

// v0.69: 型の union 全体と翻訳キーの突き合わせ。欠けると画面に生キーや生の enum が出るが、
//   typecheck / lint / CLI では捕まらないためここで網羅する。型は parse のみで読む (高速)。

const i18nDir = fileURLToPath(new URL('.', import.meta.url))
const srcDir = fileURLToPath(new URL('..', import.meta.url))
const LOCALES = ['ja', 'en'] as const

type Flat = Map<string, string>

function flatten(obj: unknown, prefix: string, out: Flat): void {
  if (obj !== null && typeof obj === 'object') {
    for (const [k, v] of Object.entries(obj)) flatten(v, prefix ? `${prefix}.${k}` : k, out)
  } else out.set(prefix, String(obj))
}

const resources = Object.fromEntries(
  LOCALES.map((locale) => {
    const byNs: Record<string, Flat> = {}
    for (const f of readdirSync(`${i18nDir}locales/${locale}`)) {
      if (!f.endsWith('.yaml')) continue
      const flat: Flat = new Map()
      flatten(YAML.parse(readFileSync(`${i18nDir}locales/${locale}/${f}`, 'utf8')), '', flat)
      byNs[f.slice(0, -5)] = flat
    }
    return [locale, byNs]
  }),
) as Record<(typeof LOCALES)[number], Record<string, Flat>>

const aliases = new Map<string, ts.TypeNode>()
for (const f of readdirSync(`${srcDir}sim/types`)) {
  if (!f.endsWith('.ts') || f.endsWith('.test.ts')) continue
  const path = `${srcDir}sim/types/${f}`
  const sf = ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true)
  sf.forEachChild((n) => {
    if (ts.isTypeAliasDeclaration(n)) aliases.set(n.name.text, n.type)
  })
}

// 文字列リテラル union (別 alias の参照を含む) を展開する。
function members(name: string): string[] {
  const visit = (node: ts.TypeNode): string[] => {
    if (ts.isUnionTypeNode(node)) return node.types.flatMap(visit)
    if (ts.isLiteralTypeNode(node) && ts.isStringLiteral(node.literal)) return [node.literal.text]
    if (ts.isTypeReferenceNode(node)) return members(node.typeName.getText())
    throw new Error(`${name}: 文字列 union として展開できない`)
  }
  const node = aliases.get(name)
  if (!node) throw new Error(`type ${name} が sim/types に無い`)
  return visit(node)
}

function missing(ns: string, keys: string[]): string[] {
  return LOCALES.flatMap((l) =>
    keys.filter((k) => !resources[l][ns]?.has(k)).map((k) => `${l} ${ns}:${k}`),
  )
}

const cross = (prefixes: string[], values: string[]): string[] =>
  prefixes.flatMap((p) => values.map((v) => `${p}${v}`))

describe('i18n 網羅性', () => {
  it('ja と en のキーと placeholder が一致する', () => {
    const diff: string[] = []
    const placeholders = (s: string) =>
      [...s.matchAll(/\{\{\s*(\w+)[^}]*\}\}/g)]
        .map((m) => m[1])
        .sort()
        .join()
    const namespaces = new Set(LOCALES.flatMap((l) => Object.keys(resources[l])))
    for (const ns of namespaces) {
      const ja = resources.ja[ns] ?? new Map<string, string>()
      const en = resources.en[ns] ?? new Map<string, string>()
      for (const k of new Set([...ja.keys(), ...en.keys()])) {
        if (/_(one|other)$/.test(k)) continue
        const a = ja.get(k)
        const b = en.get(k)
        if (a === undefined || b === undefined) diff.push(`${ns}:${k} (${a ? 'en' : 'ja'} 欠落)`)
        // events の文面は言語ごとに使う param が違ってよい (messageParamCoverage が検査する)
        else if (ns !== 'events' && placeholders(a) !== placeholders(b))
          diff.push(`${ns}:${k} (placeholder 不一致)`)
      }
    }
    expect(diff).toEqual([])
  })

  it('goal / aim の全 kind が所有者種別ごとに解決できる', () => {
    expect([
      ...missing('goals', cross(['polity.'], members('PolityGoalKind'))),
      ...missing('goals', cross(['house.'], members('HouseGoalKind'))),
      ...missing('goals', cross(['person.'], members('PersonGoalKind'))),
      ...missing('aims', cross(['polity.'], members('PolityAimKind'))),
      ...missing('aims', cross(['house.'], members('HouseAimKind'))),
      ...missing('aims', cross(['person.'], members('PersonAimKind'))),
    ]).toEqual([])
  })

  it('役職名・イベント種別・Project 種別が全て解決できる', () => {
    const roles = members('OfficeRole')
    const projectKinds = members('ProjectKind')
    expect([
      ...missing('roles', cross(['polity.', 'house.', 'merchant_company.'], roles)),
      ...missing('ui', cross(['event_type.'], members('EventType'))),
      ...missing('events', cross(['enum.projectKind.'], projectKinds)),
      ...missing('ui', cross(['detail.project_kind.', 'detail.project.effect.'], projectKinds)),
    ]).toEqual([])
  })

  it('Project 詳細の enum 欄・項目ラベルが解決できる', () => {
    const selectors = readFileSync(`${srcDir}sim/selectors/projectSelectors.ts`, 'utf8')
    const roleUnion = /type ProjectFieldRole =([^\n]*(?:\n\s*\|[^\n]*)*)/.exec(selectors)?.[1]
    const fieldRoles = [...(roleUnion ?? '').matchAll(/'(\w+)'/g)].map((m) => m[1]!)
    expect(fieldRoles.length).toBeGreaterThan(0)
    expect([
      ...missing('ui', cross(['detail.project.field.'], fieldRoles)),
      ...missing('ui', cross(['detail.person.death.'], members('DeathCircumstance'))),
      ...missing('ui', cross(['detail.province.improvement_'], members('HoldingImprovementKind'))),
      ...missing('ui', cross(['detail.realEstate.kind_'], members('RealEstateKind'))),
      ...missing('ui', cross(['detail.project.obligation_target.'], ['seizure', 'default'])),
      ...missing('entities', cross(['entity.'], ['polity', 'house', 'person', 'merchant_company'])),
      ...missing('entities', ['entity.project']),
    ]).toEqual([])
  })

  it('app の literal な t() キーが解決できる', () => {
    const walk = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
        const p = `${dir}/${e.name}`
        if (e.isDirectory()) return walk(p)
        return /\.tsx?$/.test(p) && !p.includes('.test.') ? [p] : []
      })
    const found: string[] = []
    for (const file of walk(`${srcDir}app`)) {
      const text = readFileSync(file, 'utf8')
      for (const m of text.matchAll(/\bt\(\s*'([\w.]+)'(\s*,\s*\{[^}]*?ns:\s*'(\w+)')?/g)) {
        const key = m[1]!
        const ns = m[3] ?? 'ui'
        for (const l of LOCALES) {
          const flat = resources[l][ns]
          if (!flat?.has(key) && !flat?.has(`${key}_other`)) found.push(`${l} ${ns}:${key}`)
        }
      }
    }
    expect([...new Set(found)]).toEqual([])
  })
})
