import type { TFunction } from 'i18next'

// Project 詳細の enum 欄 (ProjectInfoField の enumNs) を表示ラベルに解決する。
export function resolveEnumLabel(enumNs: string, value: string, t: TFunction): string {
  switch (enumNs) {
    case 'holdingImprovement':
      return t(`detail.province.improvement_${value}`, { defaultValue: value })
    case 'ability':
      return t(`enum.ability.${value}`, { ns: 'events', defaultValue: value })
    case 'pressureStance':
      return t(`detail.play.stance_${value}`)
    case 'politicalRightTarget':
      return t(`detail.project.right_target.${value}`)
    case 'realEstateKind':
      return t(`detail.realEstate.kind_${value}`, { defaultValue: value })
    case 'obligationKind':
      return t(`detail.project.obligation_target.${value}`, { defaultValue: value })
    default:
      return value
  }
}
