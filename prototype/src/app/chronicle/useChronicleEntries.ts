import { useState, useEffect } from 'react'
import { useSimulationStore } from '@/app/stores/simulationStore'
import type { ChronicleEntry } from '@sim/types/chronicle'
import type { ChronicleReader, EntityRefKind } from './chronicleReader'

let _reader: ChronicleReader | null = null

export function setChronicleReader(reader: ChronicleReader | null): void {
  _reader = reader
}

export function getChronicleReader(): ChronicleReader | null {
  return _reader
}

// v0.69: 窓を開いたままでも年代記が伸びるよう、世界と月の変化で読み直すための値。
//   毎 tick の読み直しは重いので月単位にする。
export function useChronicleRevision(): string {
  return useSimulationStore((s) =>
    s.session
      ? `${s.session.initialSeed}:${Math.floor(s.session.currentState.absoluteWeek / 4)}`
      : '',
  )
}

export function useChronicleEntriesForEntity(
  kind: EntityRefKind,
  id: string | undefined,
): { entries: ChronicleEntry[]; loading: boolean } {
  const [entries, setEntries] = useState<ChronicleEntry[]>([])
  const [loading, setLoading] = useState(false)
  const revision = useChronicleRevision()

  useEffect(() => {
    if (!_reader || !id) return
    let cancelled = false
    const reader = _reader
    void reader.queryByEntity(kind, id).then((result) => {
      if (!cancelled) {
        setEntries(result)
        setLoading(false)
      }
    })
    return () => {
      cancelled = true
    }
  }, [kind, id, revision])

  return { entries, loading }
}
