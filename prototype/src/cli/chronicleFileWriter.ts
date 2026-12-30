import { appendFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import type { ChronicleWriter } from '@sim/chronicle/chronicleStore'
import type { ChronicleEntry } from '@sim/types/chronicle'

// v0.69: 同じ秒に同じ seed / tag で起動しても前の年代記を上書きしないよう、既存ファイルがあれば
//   連番を付ける。'wx' は存在確認と作成を同時に行うため、並列起動でも取り合いにならない。
function createNewFile(dir: string, baseName: string): string {
  for (let n = 1; ; n++) {
    const filePath = path.resolve(dir, `${baseName}${n === 1 ? '' : `-${n}`}.jsonl`)
    try {
      writeFileSync(filePath, '', { encoding: 'utf8', flag: 'wx' })
      return filePath
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
    }
  }
}

export function createChronicleFileWriter(opts: {
  seed: string
  dir: string
  tag?: string
}): ChronicleWriter & { filePath: string } {
  // YYYY-MM-DDTHHMMSS (UTC)
  const timestamp = new Date().toISOString().replace(/[:.]/g, '').slice(0, 17)
  const parts = ['chronicle', timestamp, `seed${opts.seed}`]
  if (opts.tag) parts.push(opts.tag)
  const filePath = createNewFile(opts.dir, parts.join('-'))

  return {
    filePath,
    append(entries: ChronicleEntry[]): void {
      if (entries.length === 0) return
      const lines = entries.map((e) => JSON.stringify(e)).join('\n') + '\n'
      appendFileSync(filePath, lines, 'utf8')
    },
    flush() {
      return Promise.resolve()
    },
    clear() {
      return Promise.resolve()
    },
  }
}
