import { describe, it, expect } from 'vitest'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

// 出力形式は simulate.ts の main 全体で決まるため、実際に CLI を起動して確かめる。
const RUN = fileURLToPath(new URL('./run.mjs', import.meta.url))

function runCli(...args: string[]): { status: number | null; stdout: string; stderr: string } {
  return spawnSync(process.execPath, [RUN, '--seed', '1', '--no-chronicle', ...args], {
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
  })
}

type Line = {
  kind: string
  year: number
  week: number
  events?: unknown[]
  decisions?: unknown
  ticks?: number
  totalEvents?: number
  eventCounts?: Record<string, number>
}

describe('simulate CLI', { timeout: 60_000 }, () => {
  it('--json は各 tick を 1 行ずつ出し、最終行にイベントを繰り返さない', () => {
    const { status, stdout } = runCli('--weeks', '50', '--json')
    expect(status).toBe(0)
    const lines = stdout
      .trimEnd()
      .split('\n')
      .map((l) => JSON.parse(l) as Line)

    const ticks = lines.filter((l) => l.kind === 'tick')
    expect(ticks).toHaveLength(50)
    expect(new Set(ticks.map((l) => `${l.year}/${l.week}`)).size).toBe(50)
    expect(ticks.filter((l) => l.decisions !== undefined).map((l) => l.week)).toEqual([48])

    const last = lines.at(-1)!
    expect(lines).toHaveLength(51)
    expect(last.kind).toBe('summary')
    expect(last.ticks).toBe(50)
    expect(last.events).toBeUndefined()
    const eventCount = ticks.reduce((sum, l) => sum + (l.events?.length ?? 0), 0)
    expect(eventCount).toBeGreaterThan(0)
    expect(last.totalEvents).toBe(eventCount)
  })

  it('--report - の stdout は JSON だけになる', () => {
    const { status, stdout } = runCli('--weeks', '2', '--report', '-')
    expect(status).toBe(0)
    expect(JSON.parse(stdout)).toHaveProperty('meta.seed', '1')
  })

  it('未知のフラグは exit 1 で終わる', () => {
    const { status, stdout, stderr } = runCli('--year', '1')
    expect(status).toBe(1)
    expect(stdout).toBe('')
    expect(stderr).toContain('--year')
  })
})
