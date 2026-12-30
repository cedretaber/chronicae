// v0.66 関係性レイヤー (relation-layer-design.md §1): 国家間の敵対行為の種別と、
// それが当事者の attitude に書き込むデルタ。実際の書き込みは
// mutations/hostilityMutations.ts の recordHostileActMut。
export type HostileActKind =
  | 'seizure_started' // 押領開始 (SeizureProcess 生成時)
  | 'seizure_succeeded' // 押領成功
  | 'seizure_repelled' // 押領失敗 (deadline 失敗・War 決着とも防御側が守り切った)
  | 'war_declared' // 対外戦争の開戦
  | 'war_territory_lost' // 和平で領土喪失 (敗者側から見て)
  | 'war_defeated' // 領土喪失なしの敗戦 (税率変更等のみ)
  | 'war_repelled' // 攻撃側が敗退 (防御側が守り切った)
  | 'demand_conceded' // 外交劇の強要に屈服 (税率改定・領土割譲の受諾)
  // v0.67 征服戦争: Polity 丸ごと奪取 (ownerHouse 差し替え)。旧統治家は Polity 内に残留し
  // 新王家への深い恨みを抱く (war_defeated 等と二重計上しない — 奪取決着はこれのみ記録)。
  | 'polity_captured'
  | 'secession' // v0.71 継承危機での独立 (離れた側が aggressor、土地を失った国が victim)

// 全フィールド必須・0 = 変化なし (exactOptionalPropertyTypes 対策で optional にしない)。
export type HostileActDelta = {
  /** 被害側統治家成員 → 加害側統治家への affection デルタ */
  victimAffection: number
  /** 被害側統治家成員 → 加害側統治家への respect デルタ (畏怖+/侮り-) */
  victimRespect: number
  /** 加害側統治家成員 → 被害側統治家への respect デルタ (非 0 のときだけ双方向書き込み) */
  aggressorRespect: number
}
