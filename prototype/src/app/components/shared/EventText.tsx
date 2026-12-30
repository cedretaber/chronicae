import { Fragment, type ReactNode } from 'react'
import type { EventEntityRef, EventMessageParams } from '@sim/types/event'
import { useRenderEventSegments } from '@/app/hooks/useRenderEvent'
import { useEntityName } from '@/app/hooks/useEntityName'
import { useSimulationStore } from '@/app/stores/simulationStore'
import { resolveEntityLink, type EntityLink } from '@/app/utils/entityLink'
import { CHRONICLE_PALETTES, type ChronicleTone } from '@/app/theme/chronicle'

// イベント本文を「素のテキスト + クリック可能なエンティティ参照」として描く共有コンポーネント。
//   本文中の国名・家名・人名・地名等は、対応する entityRef があれば枠付きチップ (リンク) になる。
//   本文に現れない参照 (会戦 ⚔・総大将など) は従来どおり末尾チップとして補う (重複は出さない)。
//   EventLog (メイン日録) と ChronicleAnnal (国/家/個人の年代記) が共有する。

// hover で鉄丹 (年見出しの朱) に変化させ「リンクである」ことを明示する (tone 別の rubric 色)。
const HOVER_CLASS: Record<ChronicleTone, string> = {
  dark: 'hover:border-[#CC7A5C] hover:text-[#CC7A5C]',
  vellum: 'hover:border-[#9E3B2E] hover:text-[#9E3B2E]',
}

function LinkChip({
  name,
  title,
  tone,
  onClick,
}: {
  name: string
  title: string
  tone: ChronicleTone
  onClick: () => void
}) {
  const p = CHRONICLE_PALETTES[tone]
  return (
    <button
      type="button"
      className={`mx-px rounded-sm border px-1 align-baseline text-[10px] transition-colors ${HOVER_CLASS[tone]}`}
      style={{ borderColor: p.rail, color: p.category }}
      onClick={(e) => {
        e.stopPropagation()
        onClick()
      }}
      title={title}
    >
      {name}
    </button>
  )
}

export function EventText({
  event,
  tone,
}: {
  event: {
    messageKey: string
    messageParams: EventMessageParams
    entityRefs: readonly EventEntityRef[]
  }
  tone: ChronicleTone
}) {
  const renderSegments = useRenderEventSegments()
  const session = useSimulationStore((s) => s.session)
  const openDetailWindow = useSimulationStore((s) => s.openDetailWindow)
  const resolveName = useEntityName()

  const segments = renderSegments(event)
  const state = session?.currentState

  const nodes: ReactNode[] = []
  // 本文中でリンク化済みの (kind,id)。同一エンティティの 2 回目以降はテキストにし (チップ過多回避)、
  //   末尾チップからも除外する (本文で既に辿れるため)。
  const linkedKeys = new Set<string>()

  segments.forEach((seg, i) => {
    if (seg.kind === 'text') {
      nodes.push(<Fragment key={i}>{seg.text}</Fragment>)
      return
    }
    const key = `${seg.entityKind}:${seg.id}`
    const link = state
      ? resolveEntityLink(state, resolveName, { kind: seg.entityKind, id: seg.id })
      : null
    if (!link || linkedKeys.has(key)) {
      // リンク不可 (window 無し/消滅) または同一エンティティの再出現はテキストのまま。
      //   表示名は本文の文法に合う segment 側 (seg.text) を使い、link.name は経路解決にのみ使う。
      nodes.push(<Fragment key={i}>{seg.text}</Fragment>)
      return
    }
    linkedKeys.add(key)
    nodes.push(
      <LinkChip
        key={i}
        name={seg.text}
        title={`${link.type}: ${seg.text}`}
        tone={tone}
        onClick={() => openDetailWindow(link.type, seg.id)}
      />,
    )
  })

  // 末尾チップ: 本文に現れなかった参照のみ (種別ごとに先頭 1 件)。会戦 ⚔・総大将など本文に名が
  //   出ない参照を補完する。本文でリンク済みの種別/エンティティは重複させない。
  const trailing: EntityLink[] = []
  if (state) {
    const seenTrailingKinds = new Set<string>()
    for (const ref of event.entityRefs) {
      if (linkedKeys.has(`${ref.kind}:${ref.id}`)) continue
      if (seenTrailingKinds.has(ref.kind)) continue
      const link = resolveEntityLink(state, resolveName, ref)
      if (!link) continue
      seenTrailingKinds.add(ref.kind)
      trailing.push(link)
    }
  }

  return (
    <span>
      {nodes}
      {trailing.length > 0 && (
        <span className="ml-1 inline-flex flex-wrap gap-1 align-middle">
          {trailing.map((it) => (
            <LinkChip
              key={`${it.type}:${it.id}`}
              name={it.name}
              title={`${it.type}: ${it.name}`}
              tone={tone}
              onClick={() => openDetailWindow(it.type, it.id)}
            />
          ))}
        </span>
      )}
    </span>
  )
}
