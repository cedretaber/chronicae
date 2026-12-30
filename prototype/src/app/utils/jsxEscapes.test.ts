import { describe, it, expect } from 'vitest'
import { readFileSync, readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

// JSX のテキストと属性値の文字列では JS のエスケープが解釈されず、"\u2014" が画面にそのまま出る。
const appDir = fileURLToPath(new URL('..', import.meta.url))

function walk(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = `${dir}/${e.name}`
    if (e.isDirectory()) return walk(p)
    return p.endsWith('.tsx') ? [p] : []
  })
}

describe('JSX 内の未解釈エスケープ (v0.69)', () => {
  it('JSX テキスト・属性値に \\uXXXX を書かない', () => {
    const found: string[] = []
    for (const file of walk(appDir)) {
      const sf = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true)
      const visit = (n: ts.Node): void => {
        const literal = ts.isJsxText(n) || (ts.isStringLiteral(n) && ts.isJsxAttribute(n.parent))
        if (literal && /\\u[0-9a-fA-F]{4}/.test(n.getText(sf))) {
          const line = sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1
          found.push(`${file.slice(appDir.length)}:${line}`)
        }
        ts.forEachChild(n, visit)
      }
      visit(sf)
    }
    expect(found).toEqual([])
  })
})
