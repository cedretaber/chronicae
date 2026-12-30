import { describe, it, expect } from 'vitest'
import type { WorldState } from '../types/world'
import type { SimError } from '../mutations/errors'
import type { Project } from '../types/project'
import type { LandContractDefault } from '../types/landContractDefault'
import type { ProjectId } from '../types/ids'
import { generateWorld } from '../worldgen/generateWorld'
import { checkLifecycles } from './integrityLifecycleChecks'

function messagesAfter(mutate: (world: WorldState) => void): string[] {
  const world = structuredClone(generateWorld('lifecycle-checks').world)
  const errors: SimError[] = []
  checkLifecycles(world, errors)
  expect(errors).toEqual([])
  mutate(world)
  checkLifecycles(world, errors)
  return errors.map((e) => e.message)
}

function first<T>(record: Record<string, T>, accepts: (value: T) => boolean = () => true): T {
  const found = Object.values(record).find(accepts)
  if (found === undefined) throw new Error('fixture has no matching entity')
  return found
}

describe('checkLifecycles', () => {
  it('契約のない holding を検出する', () => {
    const messages = messagesAfter((w) => {
      w.landContractIndex.byHolding[first(w.holdings).id] = []
    })
    expect(messages).toEqual([expect.stringContaining('has no LandContract')])
  })

  it('廃絶した国に残る役職を検出する', () => {
    const messages = messagesAfter((w) => {
      const office = first(w.officeAssignments, (o) => o.active && o.organization.kind === 'polity')
      if (office.organization.kind !== 'polity') return
      w.polities[office.organization.id]!.active = false
    })
    expect(messages).toContainEqual(expect.stringContaining('belongs to inactive polity'))
  })

  it('家を離れた人物に残る家の役職を検出する', () => {
    const messages = messagesAfter((w) => {
      const office = first(w.officeAssignments, (o) => o.active && o.organization.kind === 'house')
      delete w.persons[office.holderPersonId]!.houseId
    })
    expect(messages).toContainEqual(expect.stringContaining('is not a member of'))
  })

  it('時間が進んだあとの君主不在を検出する', () => {
    const messages = messagesAfter((w) => {
      w.currentWeekOfYear = 48
    })
    expect(messages).toContainEqual(expect.stringMatching(/active Polity .* has no leader/))
  })

  it('戦争も交渉もない反乱中の国を検出する', () => {
    const messages = messagesAfter((w) => {
      first(w.polities, (p) => p.active).revoltState = { kind: 'revolting', revoltDefaultIds: [] }
    })
    expect(messages).toEqual([expect.stringContaining('neither an active war nor')])
  })

  it('消えた強制執行と、当事者の合わない契約不履行を検出する', () => {
    const messages = messagesAfter((w) => {
      const contract = first(w.landContracts, (c) => c.parentContractId === undefined)
      if (contract.holdingId === undefined) throw new Error('root contract has no holding')
      const d: LandContractDefault = {
        id: 'lcd-test' as LandContractDefault['id'],
        status: 'active',
        origin: 'tax_default',
        holdingId: contract.holdingId,
        occupiedByPolityId: contract.granteePolityId,
        claimantPolityId: contract.granteePolityId,
        targetLandContractId: contract.id,
        originalGranteePolityId: contract.granteePolityId,
        originalTaxRateToGrantor: 0,
        startedWeek: 0,
        activeEnforceProjectId: 'missing' as ProjectId,
        accumulatedUnpaidAmount: 0,
        reasonIds: [],
      }
      w.landContractDefaults[d.id] = d
    })
    expect(messages).toEqual([
      expect.stringContaining('is not an active Project'),
      expect.stringContaining('no longer matches the parties'),
    ])
  })

  it('期限を1年過ぎた Project を検出し、資金待ちは許す', () => {
    const overdue = (currentStageKey: string): string[] =>
      messagesAfter((w) => {
        // 検査が読むフィールドだけを持つ最小の Project
        w.projects['pj-test' as ProjectId] = {
          id: 'pj-test',
          kind: 'develop_holding',
          status: 'active',
          currentStageKey,
          deadlineWeek: w.absoluteWeek - 49,
        } as unknown as Project
      })
    expect(overdue('execute_project')).toEqual([expect.stringContaining('past its deadline')])
    expect(overdue('secure_budget')).toEqual([])
  })

  it('持ち主が替わった土地に残る守備隊を検出する', () => {
    const messages = messagesAfter((w) => {
      const regiment = first(w.regiments, (r) => r.status === 'active')
      const other = first(w.polities, (p) => p.id !== regiment.owner.id)
      regiment.status = 'destroyed'
      regiment.owner = { kind: 'polity', id: other.id }
    })
    expect(messages).toEqual([expect.stringContaining('destroyed Regiment')])
  })
})
