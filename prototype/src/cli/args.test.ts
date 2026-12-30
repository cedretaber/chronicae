import { describe, it, expect } from 'vitest'
import { CliArgError, parseSimulateArgs } from './args'

describe('parseSimulateArgs', () => {
  it('既定は 10 年', () => {
    expect(parseSimulateArgs([])).toMatchObject({ years: 10, totalTicks: 480 })
  })

  it('--weeks を単独で指定できる', () => {
    expect(parseSimulateArgs(['--weeks', '12'])).toMatchObject({ totalTicks: 12, years: 0.25 })
  })

  it('--years と --weeks の同時指定を拒否する', () => {
    expect(() => parseSimulateArgs(['--years', '1', '--weeks', '1'])).toThrow(CliArgError)
  })

  it.each([
    [['--year', '150']],
    [['150']],
    [['--years', 'abc']],
    [['--years', '150x']],
    [['--years', '-1']],
    [['--years', '1.5']],
    [['--years']],
    [['--years', '--json']],
    [['--weeks', 'abc']],
    [['--report-snapshot', 'abc']],
    [['--seed']],
    [['--preset', 'huge']],
    [['--preset', 'toString']],
    [['--locale', 'fr']],
    [['--config', '{']],
    [['--config', '[]']],
  ])('誤った指定 %j を拒否する', (argv) => {
    expect(() => parseSimulateArgs(argv)).toThrow(CliArgError)
  })

  it.each([
    [['--json', '--digest']],
    [['--json', '--report', '-']],
    [['--digest', '--report', '-']],
  ])('stdout を取り合う %j を拒否する', (argv) => {
    expect(() => parseSimulateArgs(argv)).toThrow(/both write to stdout/)
  })

  it('--report にファイルを指定した場合は --json と併用できる', () => {
    expect(parseSimulateArgs(['--json', '--report', 'r.json'])).toMatchObject({
      json: true,
      reportPath: 'r.json',
    })
  })
})
