import type { SimError } from '../mutations/errors'
import type { WorldState } from '../types/world'
import { isSeizureContestOngoing } from '../selectors/seizureSelectors'

// v0.65 SeizureProcess / Claim の整合性検査。
//   SeizureProcess の非 terminal status は 'active' | 'contested'
//   (terminal = 'succeeded' | 'failed' | 'cancelled'。seizureMutations.ts の
//   isTerminalSeizureStatus と同じ分類)。Claim は status === 'active' のみが対象。
//
//   NOTE (task-10): aggressorPolityId/defenderPolityId/claimantPolityId は existence のみを
//   検査し、`.active` までは要求しない。150y×4seed 実測 (2026-07-02) で、4 seed 中 3 seed が
//   `claimantPolityId is ... inactive`、2 seed が SeizureProcess 側の同種違反で年内に落ちた
//   (rare edge case ではなく通常発生)。原因は War の cancelOrphanedWarsSystem (§7.9) に相当する
//   「参加 Polity が inactive 化したら該当 entity を軟着陸させる」システムが Claim/SeizureProcess
//   にはまだ無いこと、および Claim は「Holding を失った瞬間」に生成される
//   (createClaimFromLostTerritoryMut 呼び出し箇所参照) ため、それが最後の Holding だった場合
//   claimant は生成直後に landless=inactive (§25 #17) になるのが通常経路であること。
//   `.active` を要求すると偽陽性 (false positive) を量産するため、existence のみに緩和する。
//   将来 cancelOrphanedWarsSystem 相当の cleanup system が実装されたら `.active` 復帰を検討。

function isNonTerminalSeizureStatus(status: string): boolean {
  return status === 'active' || status === 'contested'
}

export function checkSeizureClaim(state: WorldState, errors: SimError[]): void {
  const err = (message: string): void => {
    errors.push({ code: 'INTEGRITY_VIOLATION', message })
  }

  // --- SeizureProcess ---
  const seenHoldingIds = new Set<string>()
  for (const process of Object.values(state.seizureProcesses)) {
    if (!process || !isNonTerminalSeizureStatus(process.status)) continue

    if (!state.polities[process.aggressorPolityId]) {
      err(
        `${process.status} SeizureProcess ${process.id} aggressorPolityId ${process.aggressorPolityId} does not exist`,
      )
    }

    if (!state.polities[process.defenderPolityId]) {
      err(
        `${process.status} SeizureProcess ${process.id} defenderPolityId ${process.defenderPolityId} does not exist`,
      )
    }

    if (!state.holdings[process.holdingId]) {
      err(
        `${process.status} SeizureProcess ${process.id} holdingId ${process.holdingId} does not exist`,
      )
    }

    // v0.68: 係争中の押領は、必ず進行中の外交劇か戦争が決着をつける
    //   (どちらも無ければ seizureContestReconcileSystem が失敗させているはず)。
    if (process.status === 'contested' && !isSeizureContestOngoing(state, process)) {
      err(`contested SeizureProcess ${process.id} has no ongoing diplomatic play or war`)
    }

    const holdingKey = process.holdingId as string
    if (seenHoldingIds.has(holdingKey)) {
      err(
        `Holding ${process.holdingId} has multiple ${process.status} SeizureProcesses (duplicate: ${process.id})`,
      )
    }
    seenHoldingIds.add(holdingKey)

    // NOTE (task-10): `aggressorProjectId` existence is intentionally NOT checked here.
    //   task-8-report.md (§ "Does the Project's own progress/targetProgress still matter")
    //   documents that the execute_seizure Project keeps running its own generic
    //   advance_project-style completion in parallel (Model 1, chosen deliberately over
    //   freezing it). It routinely self-completes and is deleted by projectOutcomeSystem
    //   while the SeizureProcess itself stays 'active'/'contested' and coasts on the
    //   weekly progress rate alone. A dangling aggressorProjectId is therefore a documented,
    //   legal transient state, not a corruption signal — asserting it here produced false
    //   positives during v0.65 development (observed within 40y). Revisit only if a future
    //   task closes the Project/SeizureProcess lifecycle coupling (task-8-report's deferred
    //   "Model 2" alternative).
  }

  // --- Claim ---
  for (const claim of Object.values(state.claims)) {
    if (!claim || claim.status !== 'active') continue

    if (!state.polities[claim.claimantPolityId]) {
      err(`active Claim ${claim.id} claimantPolityId ${claim.claimantPolityId} does not exist`)
    }

    if (!state.holdings[claim.holdingId]) {
      err(`active Claim ${claim.id} holdingId ${claim.holdingId} does not exist`)
    }
  }
}
