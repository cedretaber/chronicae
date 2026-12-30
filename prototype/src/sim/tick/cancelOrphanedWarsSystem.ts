import type { TickContext } from './context'
import type { WorldState } from '../types/world'
import type { PolityId, WarId } from '../types/ids'
import {
  updateWar,
  getWarPrimaryAttacker,
  getWarPrimaryDefender,
  removeWarParticipantMut,
} from '../mutations/warMutations'
import { isOrganizationActive } from '../selectors/organizationSelectors'
import { resolveRevoltWithoutVictory } from '../mutations/worldStructureMutations'
import { emitWarEnded } from './warEvents'
import { awardWarOutcomeCtx } from '../helpers/awardHelpers'

// v0.34 §7.9 cancelOrphanedWarsSystem【必須】
//
// 戦争は数年続くため、その間に participant polity/house が別要因 (属州独立・併合・revolt など) で
// missing/inactive になりうる。IntegrityCheck §14.4 は active War の participant が active であることを
// 要求するため、放置すると long-run で必ず違反 throw する。
//
// active War の primary participant が missing/inactive なら cancelled 化し WarGoal は実行しない。
//
// 配置 (§B advisor①): spec §10 の「Progress/Settlement の前」から変更し、
//   polityOwnerConsistencySystem / organizationConsistencySystem の後ろ・cleanupWarSystem の前に置く。
//   理由: PeaceSettlement が holding 移転で defender を landless 化 → 同 tick 後段の
//   polityOwnerConsistencySystem が extinct 化 → その polity が別 active War の participant の場合、
//   本 system が後段にいないと年末 integrity で throw する。warScore 計算の安全は
//   WarProgress/PeaceSettlement 冒頭の dead-participant guard が担保する。
//   取りこぼし防止のため 1w で走らせる (年末 integrity が必ず本 system 通過後になる)。

export function runCancelOrphanedWarsSystem(ctx: TickContext): TickContext {
  const absoluteWeek = ctx.state.absoluteWeek
  const activeWarIds = Object.keys(ctx.state.wars)
    .sort()
    .filter((id) => ctx.state.wars[id as WarId]?.status === 'active')
  if (activeWarIds.length === 0) return resolveStrandedRevolts(ctx)

  const ws: WorldState = {
    ...ctx.state,
    wars: { ...ctx.state.wars },
    warIndex: {
      ...ctx.state.warIndex,
      byParticipant: { ...ctx.state.warIndex.byParticipant },
    },
  }
  const cancelled: WarId[] = []
  let removedSupporters = 0

  for (const idStr of activeWarIds) {
    const wid = idStr as WarId
    const war = ws.wars[wid]
    if (!war) continue
    // 経路 A (§15.2): primary inactive → War cancel (既存)。
    const atk = getWarPrimaryAttacker(war)?.actor
    const def = getWarPrimaryDefender(war)?.actor
    const orphaned =
      !atk || !def || !isOrganizationActive(ws, atk) || !isOrganizationActive(ws, def)
    if (orphaned) {
      updateWar(ws, wid, { status: 'cancelled', endedWeek: absoluteWeek })
      cancelled.push(wid)
      continue
    }
    // 経路 B (v0.43 §15.2): supporter inactive → participant 除去・War 継続・イベント無し (無音除去)。
    for (const side of [war.attacker, war.defender]) {
      for (const p of side.participants) {
        if (p.primary) continue
        if (isOrganizationActive(ws, p.actor)) continue
        if (removeWarParticipantMut(ws, wid, p.actor)) removedSupporters++
      }
    }
  }
  if (cancelled.length === 0 && removedSupporters === 0) return resolveStrandedRevolts(ctx)
  if (cancelled.length === 0) return resolveStrandedRevolts({ ...ctx, state: ws })

  let next: TickContext = { ...ctx, state: ws }
  for (const wid of cancelled) {
    const w = next.state.wars[wid]
    // v0.44 §8.4: cancelled War は双方に固定小経験のみ (評判なし)
    if (w) next = awardWarOutcomeCtx(emitWarEnded(next, w), w)
  }
  return resolveStrandedRevolts(next)
}

// v0.69: 戦争も開戦前の交渉も残っていないのに「反乱中」のままの共和国を決着させる。
//   戦争の中止 (相手国の消滅)、開戦の見送り、交渉の取り消しのどれで取り残されても、毎週ここで拾う。
function resolveStrandedRevolts(ctx: TickContext): TickContext {
  const { state } = ctx
  const revoltingIds = Object.values(state.polities)
    .filter((p) => p.active && p.revoltState?.kind === 'revolting')
    .map((p) => p.id)
    .sort()
  if (revoltingIds.length === 0) return ctx

  const engaged = new Set<PolityId>()
  for (const war of Object.values(state.wars)) {
    if (war.status !== 'active') continue
    for (const goal of war.warGoals) {
      if (goal.kind === 'popular_revolt_independence') engaged.add(goal.commonwealthPolityId)
    }
  }
  for (const play of Object.values(state.diplomaticPlays)) {
    if (play.status !== 'active' && play.status !== 'escalated') continue
    if (play.kind === 'revolt_negotiation' && play.initiator.kind === 'polity') {
      engaged.add(play.initiator.id)
    }
  }
  let next = ctx
  for (const id of revoltingIds) {
    if (!engaged.has(id)) next = resolveRevoltWithoutVictory(next, id)
  }
  return next
}
