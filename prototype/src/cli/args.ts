import type { WorldPresetName } from '@sim/worldgen/worldPresets'
import { WORLD_PRESETS } from '@sim/worldgen/worldPresets'
import { WEEKS_PER_YEAR } from '@sim/utils/timeUtils'
import type { LocaleCode } from '../i18n/types'

const DEFAULT_YEARS = 10
const LOCALES: readonly LocaleCode[] = ['en', 'ja']

// 引数の誤りを表す。呼び出し側でメッセージを出して exit 1 にする。
export class CliArgError extends Error {}

export type SimulateArgs = {
  seed: string
  // 実行する tick 数 (1 tick = 1 週)。--years / --weeks のどちらで指定しても、ここに揃える
  totalTicks: number
  // totalTicks を年に換算した値。--weeks 指定時は小数になりうる
  years: number
  json: boolean
  integrityPerSystem: boolean
  debug: boolean
  perf: boolean
  dumpWorld: boolean
  digest: boolean
  configOverrides: Record<string, unknown>
  reportPath: string | undefined
  reportSnapshotYears: number
  preset: WorldPresetName | undefined
  locale: LocaleCode
  noChronicle: boolean
  chronicleDir: string
  chronicleTag: string | undefined
  showHelp: boolean
}

function parseCount(flag: string, value: string): number {
  // parseInt は '150x' や '1e3' を黙って読み替えるため、数字だけの指定に限る。
  if (!/^\d+$/.test(value)) {
    throw new CliArgError(`${flag} must be a non-negative integer (got "${value}")`)
  }
  return Number(value)
}

function parseConfigOverrides(value: string): Record<string, unknown> {
  let parsed: unknown
  try {
    parsed = JSON.parse(value)
  } catch {
    throw new CliArgError('--config value is not valid JSON')
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new CliArgError('--config value must be a JSON object')
  }
  return parsed as Record<string, unknown>
}

// v0.69: 誤った指定を黙って読み飛ばすと、検証していないゲートが成功に見える。未知のフラグ・値の欠落・
//   数値でない値はすべて CliArgError にする。argv はフラグ以降だけを渡す (process.argv.slice(2))。
export function parseSimulateArgs(argv: readonly string[]): SimulateArgs {
  let years: number | undefined
  let weeks: number | undefined
  const args: SimulateArgs = {
    seed: 'chronicae-default',
    totalTicks: 0,
    years: 0,
    json: false,
    integrityPerSystem: false,
    debug: false,
    perf: false,
    dumpWorld: false,
    digest: false,
    configOverrides: {},
    reportPath: undefined,
    reportSnapshotYears: 0,
    preset: undefined,
    locale: 'en',
    noChronicle: false,
    chronicleDir: '.',
    chronicleTag: undefined,
    showHelp: false,
  }

  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i]!
    const takeValue = (): string => {
      const value = argv[++i]
      if (value === undefined || value.startsWith('--')) {
        throw new CliArgError(`${flag} requires a value`)
      }
      return value
    }

    switch (flag) {
      case '--seed':
        args.seed = takeValue()
        break
      case '--years':
        years = parseCount(flag, takeValue())
        break
      case '--weeks':
        weeks = parseCount(flag, takeValue())
        break
      case '--json':
        args.json = true
        break
      case '--integrity-per-system':
        args.integrityPerSystem = true
        break
      case '--debug':
        args.debug = true
        break
      case '--perf':
        args.perf = true
        break
      case '--dump-world':
        args.dumpWorld = true
        break
      case '--digest':
        args.digest = true
        break
      case '--config':
        args.configOverrides = parseConfigOverrides(takeValue())
        break
      case '--report':
        args.reportPath = takeValue()
        break
      case '--report-snapshot':
        args.reportSnapshotYears = parseCount(flag, takeValue())
        break
      case '--preset': {
        const value = takeValue()
        if (!Object.hasOwn(WORLD_PRESETS, value)) {
          throw new CliArgError(
            `--preset must be one of: ${Object.keys(WORLD_PRESETS).join(', ')} (got "${value}")`,
          )
        }
        args.preset = value as WorldPresetName
        break
      }
      case '--locale': {
        const value = takeValue()
        const locale = LOCALES.find((l) => l === value)
        if (locale === undefined) {
          throw new CliArgError(`--locale must be one of: ${LOCALES.join(', ')} (got "${value}")`)
        }
        args.locale = locale
        break
      }
      case '--no-chronicle':
        args.noChronicle = true
        break
      case '--chronicle-dir':
        args.chronicleDir = takeValue()
        break
      case '--chronicle-tag':
        args.chronicleTag = takeValue()
        break
      case '--help':
        args.showHelp = true
        break
      default:
        throw new CliArgError(`unknown option "${flag}" (see --help)`)
    }
  }

  if (years !== undefined && weeks !== undefined) {
    throw new CliArgError('--years and --weeks cannot be specified together')
  }
  args.totalTicks = weeks ?? (years ?? DEFAULT_YEARS) * WEEKS_PER_YEAR
  args.years = args.totalTicks / WEEKS_PER_YEAR

  // stdout を機械可読にする 3 つは、混ぜると読めない出力になるので同時に指定できない。
  const stdoutFormats = [
    ...(args.json ? ['--json'] : []),
    ...(args.digest ? ['--digest'] : []),
    ...(args.reportPath === '-' ? ['--report -'] : []),
  ]
  if (stdoutFormats.length > 1) {
    throw new CliArgError(`${stdoutFormats.join(' and ')} cannot be combined: both write to stdout`)
  }

  return args
}
