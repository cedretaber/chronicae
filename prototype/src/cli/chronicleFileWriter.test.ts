import { afterEach, beforeEach, describe, it, expect } from 'vitest'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { ChronicleEntry } from '@sim/types/chronicle'
import { createChronicleFileWriter } from './chronicleFileWriter'

describe('createChronicleFileWriter', () => {
  let dir: string
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'chronicle-'))
  })
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it('同じ seed / tag で続けて作っても前のファイルを上書きしない', () => {
    const opts = { seed: '1', dir, tag: 't' }
    const first = createChronicleFileWriter(opts)
    first.append([{ id: 'ce-0' } as unknown as ChronicleEntry])
    const second = createChronicleFileWriter(opts)

    expect(second.filePath).not.toBe(first.filePath)
    expect(readFileSync(first.filePath, 'utf8')).toBe('{"id":"ce-0"}\n')
  })
})
