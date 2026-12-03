// Gate evaluation and per-cell metrics. Browser-safe, so the studio scores runs as the CLI does.
import { gatesLabel } from '../gate.ts'
import type {
  CellMetrics,
  CellRecord,
  FingerprintParts,
  ScoreSummary,
  TrialRecord,
} from '../history/types.ts'
import { median, passAtKMap } from '../stats.ts'
import type { GateResult, Outcome, ResolvedGate } from '../types.ts'

/** The gate's part of a fingerprint: omitted for a single eval-level `allPass()`. */
export const gatePart = (gates: readonly ResolvedGate[]): Pick<FingerprintParts, 'gate'> => {
  if (gates.length === 1 && gates[0]?.kind === 'all-pass') return {}
  return { gate: gates.length ? gatesLabel(gates) : 'none' }
}

/** Any failure fails; then infra errors; then all-skipped; else pass. */
export function worstOutcome(outcomes: Outcome[]): Outcome {
  if (outcomes.includes('fail')) return 'fail'
  if (outcomes.includes('infra_error')) return 'infra_error'
  if (outcomes.length > 0 && outcomes.every((o) => o === 'skipped')) return 'skipped'
  return outcomes.length ? 'pass' : 'skipped'
}

/** How the counted trials scored; a trial without a score counts 1 for a pass, 0 for a fail. */
export function scoresOf(trials: ReadonlyArray<Pick<TrialRecord, 'outcome' | 'score'>>) {
  const counted = trials.filter((a) => a.outcome === 'pass' || a.outcome === 'fail')
  if (!counted.length) return { meanScore: null, passAtK: null, passHatK: null }
  const sum = counted.reduce((s, a) => s + (a.score ?? (a.outcome === 'pass' ? 1 : 0)), 0)
  return {
    meanScore: sum / counted.length,
    passAtK: counted.some((a) => a.outcome === 'pass') ? 1 : 0,
    passHatK: counted.every((a) => a.outcome === 'pass') ? 1 : 0,
  } satisfies ScoreSummary
}

/** Each measure's mean over the summaries that have it; null where none does. */
export function meanScores(summaries: ReadonlyArray<ScoreSummary | undefined>): ScoreSummary {
  const mean = (key: keyof ScoreSummary) => {
    const xs = summaries.flatMap((s) => (s?.[key] == null ? [] : [s[key] as number]))
    return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null
  }
  return { meanScore: mean('meanScore'), passAtK: mean('passAtK'), passHatK: mean('passHatK') }
}

/** The cells an eval's pass gates apply to: the variants on a compare, else every cell. */
export const targetCells = <C extends Pick<CellRecord, 'role'>>(cells: readonly C[]): C[] =>
  cells.some((c) => c.role === 'variant') ? cells.filter((c) => c.role === 'variant') : [...cells]

/** Whether `cell`'s failures gate its eval (never a baseline in a `compare` eval). */
export const cellIsGated = (
  cells: readonly Pick<CellRecord, 'role'>[],
  cell: Pick<CellRecord, 'role'>,
  evalGated: boolean,
): boolean => evalGated && (cell.role === 'variant' || !cells.some((c) => c.role === 'variant'))

export const passRateOf = (outcomes: Outcome[]) => {
  const pass = outcomes.filter((o) => o === 'pass').length
  const counted = pass + outcomes.filter((o) => o === 'fail').length
  return counted ? pass / counted : null
}

const meanNums = (xs: readonly number[]): number | null =>
  xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null

const micro = (usd: number) => Math.round(usd * 1e6) / 1e6

/** Total known USD cost (agent + judge calls) for one trial; null when neither is reported. */
export function trialCostUsd(t: TrialRecord): number | null {
  const judgeCalls = [...t.judgements, ...(t.grades ?? []).flatMap((g) => g.judge?.calls ?? [])]
  const hasAgent = t.cost !== undefined
  const hasJudge = judgeCalls.some((j) => j.cost !== undefined)
  if (!hasAgent && !hasJudge) return null
  const agent = t.cost?.usd ?? 0
  const judge = judgeCalls.reduce((s, j) => s + (j.cost?.usd ?? 0), 0)
  return agent + judge
}

/** Per-cell pass, unbiased pass@k, pass^k, and passing/all-trial effort & cost metrics. */
export function cellMetrics(
  trials: readonly TrialRecord[],
  cellCost?: CellRecord['cost'],
): CellMetrics {
  const counted = trials.filter(
    (t) => (t.outcome === 'pass' || t.outcome === 'fail') && t.error?.kind !== 'aborted',
  )
  const passing = counted.filter((t) => t.outcome === 'pass')
  const n = counted.length
  const c = passing.length

  const stepsOf = (list: readonly TrialRecord[]) =>
    median(list.flatMap((t) => (t.activity.llmCalls != null ? [t.activity.llmCalls] : [])))

  const countedCosts = counted.flatMap((t) => {
    const usd = trialCostUsd(t)
    return usd === null ? [] : [usd]
  })
  const costUsd = countedCosts.length ? micro(meanNums(countedCosts) as number) : null

  const allTrialCosts = trials.flatMap((t) => {
    const usd = trialCostUsd(t)
    return usd === null ? [] : [usd]
  })
  const totalKnownUsd =
    cellCost?.agent !== undefined || cellCost?.judge !== undefined
      ? (cellCost.agent?.usd ?? 0) + (cellCost.judge?.usd ?? 0)
      : allTrialCosts.length > 0
        ? allTrialCosts.reduce((a, b) => a + b, 0)
        : null
  const costPerSuccess = c > 0 && totalKnownUsd !== null ? micro(totalKnownUsd / c) : null

  return {
    passRate: n ? c / n : null,
    passAtK: passAtKMap(n, c),
    passHatK: n ? (c === n ? 1 : 0) : null,
    steps: stepsOf(counted),
    passingSteps: stepsOf(passing),
    toolCalls: median(counted.map((t) => t.activity.tools)),
    passingToolCalls: median(passing.map((t) => t.activity.tools)),
    durationMs: median(counted.map((t) => t.durationMs)),
    passingDurationMs: median(passing.map((t) => t.durationMs)),
    costUsd,
    costPerSuccess,
  }
}

/** Whether a single pass gate passes for a cell. */
export function cellPassesGate(
  cell: Pick<CellRecord, 'pass' | 'fail' | 'passRate' | 'scores' | 'rate' | 'bestOf'>,
  gate: Exclude<ResolvedGate, { kind: 'min-lift' }>,
): boolean {
  const counted = cell.pass + cell.fail
  if (counted === 0) return false
  if (gate.kind === 'all-pass') {
    return cell.bestOf !== undefined ? cell.pass > cell.fail : cell.fail === 0
  }
  if (gate.kind === 'any-pass') {
    const passAtK = cell.scores?.passAtK
    return passAtK !== undefined && passAtK !== null ? passAtK >= 1 : cell.pass > 0
  }
  const rate = cell.rate?.rate ?? cell.passRate
  return rate !== null && rate >= gate.rate
}

/** Whether a `min-lift` gate passes for a single lift lower bound. */
export const liftPassesMin = (lo: number, min: number): boolean => (min === 0 ? lo > 0 : lo >= min)

/**
 * Outcome of one cell under the eval's resolved gates.
 * In `compare`, baselines aren't gated by pass/lift gates and report their own trial summary.
 */
export function cellOutcome(
  outcomes: Outcome[],
  gates: readonly ResolvedGate[],
  options: {
    role?: CellRecord['role']
    hasVariants?: boolean
    bestOf?: number
    rate?: number
    liftLo?: number
  } = {},
): Outcome {
  const isBaselineInCompare = options.role === 'baseline' && options.hasVariants
  if (isBaselineInCompare || gates.length === 0) return worstOutcome(outcomes)
  const pass = outcomes.filter((o) => o === 'pass').length
  const fail = outcomes.filter((o) => o === 'fail').length
  const counted = pass + fail
  if (counted === 0) return worstOutcome(outcomes)

  const rate = pass / counted
  const cell = {
    pass,
    fail,
    passRate: rate,
    rate: options.rate !== undefined ? ({ rate: options.rate } as CellRecord['rate']) : undefined,
    bestOf: options.bestOf,
  }

  for (const g of gates) {
    if (g.kind === 'min-lift') {
      if (options.liftLo !== undefined && !liftPassesMin(options.liftLo, g.min)) return 'fail'
    } else if (!cellPassesGate(cell, g)) {
      return 'fail'
    }
  }
  return 'pass'
}

type GateEvalCell = Pick<
  CellRecord,
  'role' | 'pass' | 'fail' | 'passRate' | 'outcome' | 'bestOf'
> & {
  scores?: CellRecord['scores']
  rate?: CellRecord['rate']
  lift?: { interval?: { lo: number }; lo?: number }
}

/**
 * Evaluates every resolved gate on an eval's cells (and pooled family lifts, when present).
 * Pass gates apply to variant cells in `compare`, or to all cells otherwise.
 */
export function evaluateGates(
  gates: readonly ResolvedGate[],
  cells: readonly GateEvalCell[],
  lifts?: readonly { interval: { lo: number } }[],
  opts?: { pooled?: boolean },
): { gated: boolean; results: GateResult[]; outcome: Outcome } {
  const hasVariants = cells.some((c) => c.role === 'variant')
  const targets = targetCells(cells)
  const countedTargets = targets.filter((c) => c.pass + c.fail > 0)
  const liftLoOf = (c: GateEvalCell): number | undefined => c.lift?.interval?.lo ?? c.lift?.lo
  const results: GateResult[] = gates.map((g) => {
    if (g.kind === 'min-lift') {
      if (opts?.pooled && !lifts?.length) return { ...g, outcome: 'skipped', actual: null }
      const los = lifts?.length
        ? lifts.map((l) => l.interval.lo)
        : countedTargets.flatMap((c) => {
            const lo = liftLoOf(c)
            return lo !== undefined ? [lo] : []
          })
      if (los.length === 0) return { ...g, outcome: 'skipped', actual: null }
      const actual = Math.min(...los)
      const allHaveLift = lifts?.length
        ? true
        : countedTargets.every((c) => liftLoOf(c) !== undefined)
      const passed = allHaveLift && los.every((lo) => liftPassesMin(lo, g.min))
      return { ...g, outcome: passed ? 'pass' : 'fail', actual }
    }
    if (countedTargets.length === 0) return { ...g, outcome: 'skipped', actual: null }
    const rates = countedTargets.flatMap((c) => {
      const r =
        g.kind === 'any-pass'
          ? (c.scores?.passAtK ?? (c.pass > 0 ? 1 : 0))
          : (c.rate?.rate ?? c.passRate)
      return r !== null ? [r] : []
    })
    const actual = rates.length ? Math.min(...rates) : null
    const passed = countedTargets.every((c) => cellPassesGate(c, g))
    return { ...g, outcome: passed ? 'pass' : 'fail', actual }
  })

  const gated = gates.length > 0
  const nonBaselineOutcomes = cells.map((c) =>
    hasVariants && c.role === 'baseline' && c.outcome === 'fail' ? 'pass' : c.outcome,
  )
  if (!gated) {
    return { gated: false, results: [], outcome: worstOutcome(nonBaselineOutcomes) }
  }
  if (countedTargets.length === 0) {
    return { gated: true, results, outcome: worstOutcome(nonBaselineOutcomes) }
  }
  if (results.some((r) => r.outcome === 'fail')) {
    return { gated: true, results, outcome: 'fail' }
  }
  if (cells.some((c) => c.outcome === 'infra_error')) {
    return { gated: true, results, outcome: 'infra_error' }
  }
  return { gated: true, results, outcome: 'pass' }
}
