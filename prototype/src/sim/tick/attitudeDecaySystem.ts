import type { TickContext } from './context'
import type { PersonId, PopGroupId } from '../types/ids'

export function runAttitudeDecaySystem(ctx: TickContext): TickContext {
  const rate = ctx.config.attitudeMonthlyRetentionRate
  const epsilon = ctx.config.attitudePruneEpsilon

  // v013-residual: simple-batch — 全員の attitudes を retention rate 倍する単純畳み込み。
  // v0.66 §2: decay 後に |affection|+|respect| < attitudePruneEpsilon のキーは削除する
  // (キーが無限に蓄積するのを防ぐ。getAttitudeOrDefault は不在キーに {0,0} を返すため
  //  読み取り側の意味論は不変。IfExists 系 mutation は purge 後に更新しなくなるが、
  //  ほぼ 0 まで風化した関係が routine 更新から外れるのは意図した挙動)。
  const newPersons = { ...ctx.state.persons }
  for (const personId of Object.keys(newPersons).sort() as PersonId[]) {
    const person = newPersons[personId]
    if (!person || !person.alive) continue

    const hasAnyAttitude = Object.keys(person.attitudes).length > 0
    if (!hasAnyAttitude) continue

    const decayedAttitudes: typeof person.attitudes = {}
    for (const [key, att] of Object.entries(person.attitudes)) {
      const affection = att.affection * rate
      const respect = att.respect * rate
      if (Math.abs(affection) + Math.abs(respect) < epsilon) continue
      decayedAttitudes[key] = { affection, respect }
    }
    newPersons[personId] = { ...person, attitudes: decayedAttitudes }
  }

  // v013-residual: simple-batch — PopGroup 全員の attitudes を retention rate 倍。上記と同様
  // v0.66 §2: decay 後に |affection|+|respect| < attitudePruneEpsilon のキーは削除する
  const newPopGroups = { ...ctx.state.popGroups }
  for (const popId of Object.keys(newPopGroups).sort() as PopGroupId[]) {
    const pop = newPopGroups[popId]
    if (!pop) continue

    const hasAnyAttitude = Object.keys(pop.attitudes).length > 0
    if (!hasAnyAttitude) continue

    const decayedAttitudes: typeof pop.attitudes = {}
    for (const [key, att] of Object.entries(pop.attitudes)) {
      const affection = att.affection * rate
      const respect = att.respect * rate
      if (Math.abs(affection) + Math.abs(respect) < epsilon) continue
      decayedAttitudes[key] = { affection, respect }
    }
    newPopGroups[popId] = { ...pop, attitudes: decayedAttitudes }
  }

  return {
    ...ctx,
    state: {
      ...ctx.state,
      persons: newPersons,
      popGroups: newPopGroups,
    },
  }
}
