// The result blocks every surface prints (the terminal, `reeval show`): eval header with its
// gates, per-cell rollup table (`pass rate`, `pass^k`, `pass@k`, passing-only effort, `cost / pass`,
// `vs baseline`), per-trial breakdown with deterministic `what happened`, then `questions
// (report-only)`, observations, and the tally. Pure and deterministic.

import stringWidth from 'string-width'
import type { Interval } from '../stats.ts'
import { median } from '../stats.ts'
import { clip, formatDuration, plural } from '../text.ts'
import { formatUsd } from '../view/cost.ts'
import { formatCount } from '../view/effort.ts'
import { gateStatusLine, standing, tallyParts } from '../view/gate-display.ts'
import type { Measure } from '../view/measures.ts'
import { type ObservedTally, observedLine } from '../view/observations.ts'
import type { RunRemarks } from '../view/remarks.ts'
import { scorePercent } from '../view/report/format.ts'
import type {
  Across,
  CaseResult,
  CellError,
  CellResult,
  CheckResult,
  Effect,
  EvalResult,
  PooledEnvironment,
  QuestionResult,
  ScoredTrial,
  SuiteResult,
  TrialQuestionResult,
} from '../view/suite.ts'
import { canceledOf, countedOf } from '../view/suite.ts'
import { type Colors, colors, type Paint } from './colors.ts'
import { remarkLines } from './remarks.ts'
import { expands, failureFacts, location, MARK, notRunCases } from './target.ts'

export type Layout = {
  kind: 'results' | 'measure' | 'agents' | 'both' | 'regressions'
  /** An eval with `cases`: the kind's rows, one per case, inside one block. */
  family: boolean
}

/** The block for an eval: a pure function of its shape. */
export function layout(across: Across, isFamily: boolean, isCompare: boolean): Layout {
  if (isCompare) return { kind: 'regressions', family: false }
  const kind =
    across === 'change'
      ? 'measure'
      : across === 'harness'
        ? 'agents'
        : across === 'both'
          ? 'both'
          : 'results'
  return { kind, family: isFamily }
}

export type RenderOptions = {
  color: boolean
  /** `-v`: each variant's difference and interval under its effect word. */
  verbose: boolean
  /** Lines between the blocks and the tally, as they are: the run's time and where its results are. */
  notes?: string[]
}

/** Where a block's name starts, after its verdict word. */
export const HEAD = 17
/** The narrowest a row's label column is, so short labels line up under the name. */
const LABEL = 17
const ASSERTION_MAX = 160
const CHECK_LABEL_MAX = 48

/** A check's label on one line: an expected value can carry line breaks. */
export const checkLabel = (label: string) => clip(label.replace(/\s*\n\s*/g, ' '), CHECK_LABEL_MAX)

const EFFECT: Record<Effect, string> = {
  better: 'helped',
  worse: 'made it worse',
  same: 'same',
}

export type Text = { text: string; paint?: Paint }
/** One row: its cells line up with the other rows of its table. A `loose` row's later cells don't widen their columns. */
type Row = { indent: number; cells: Array<string | Text>; loose?: boolean }
/** A line printed as it is, under a row. */
type Free = { indent: number; free: string | Text }
export type Item = Row | Free

export const t = (text: string, paint?: Paint): Text => ({ text, paint })
const textOf = (cell: string | Text) => (typeof cell === 'string' ? cell : cell.text)
export const show = (cell: string | Text) =>
  typeof cell === 'string' ? cell : cell.paint ? cell.paint(cell.text) : cell.text

/**
 * Aligned rows: the first column is as wide as the widest label with its indent (at least
 * `LABEL`), the others as their widest cell, two spaces apart. Free lines print as they are.
 */
export function table(items: Item[], width = LABEL): string[] {
  const rows = items.filter((i): i is Row => 'cells' in i)
  const first = Math.max(
    width,
    ...rows
      .filter((r) => r.cells.length > 1)
      .map((r) => r.indent + stringWidth(textOf(r.cells[0] ?? ''))),
  )
  const widths: number[] = []
  for (const r of rows) {
    if (r.loose) continue
    r.cells.forEach((cell, i) => {
      if (i > 0) widths[i] = Math.max(widths[i] ?? 0, stringWidth(textOf(cell)))
    })
  }
  return items.map((item) => {
    const pad = ' '.repeat(item.indent)
    if ('free' in item) return `${pad}${show(item.free)}`
    const out = item.cells.map((cell, i) => {
      const width = i === 0 ? first - item.indent : (widths[i] ?? 0)
      const fill = ' '.repeat(Math.max(0, width - stringWidth(textOf(cell))))
      return i === item.cells.length - 1 ? show(cell) : `${show(cell)}${fill}`
    })
    return `${pad}${out.join('  ')}`.trimEnd()
  })
}

/**
 * `80% (4/5)`, with trials that didn't count named (`· 1 infra error · 1 canceled · 1 skipped`).
 */
function passRateCell(cell: CellResult): string {
  const canceled = canceledOf(cell)
  const counted = countedOf(cell)
  const notNeeded = cell.notNeeded ?? 0
  const skipped = cell.skipped - notNeeded
  const head =
    counted > 0 && cell.metrics.passRate !== null
      ? `${scorePercent(cell.metrics.passRate)} (${cell.passed}/${counted})`
      : ''
  const parts = [
    head,
    cell.infraError ? plural(cell.infraError, 'infra error') : '',
    canceled ? `${canceled} canceled` : '',
    skipped ? `${skipped} skipped` : '',
    notNeeded ? `${notNeeded} not needed (best of ${cell.bestOf})` : '',
  ].filter(Boolean)
  return parts.length ? parts.join(' · ') : 'not run'
}

/**
 * Passing-trial median when `hasPass`, else all-trial median in dim parentheses `(value)`,
 * else dim `–` when unreported.
 */
function effortCell(
  c: Colors,
  passing: number | null,
  all: number | null,
  hasPass: boolean,
  fmt: (v: number) => string,
): string | Text {
  if (hasPass) return passing !== null ? fmt(passing) : t('–', c.dim)
  return all !== null ? t(`(${fmt(all)})`, c.dim) : t('–', c.dim)
}

/** `pass@k` column value: `3` when `maxK >= 3` (unless an `any-pass` gate targets `maxK`), else `maxK`. */
function pickPassAtK(cells: readonly CellResult[], hasAnyPass: boolean): number {
  const maxK = Math.max(0, ...cells.map((x) => countedOf(x)))
  if (maxK < 2) return 0
  if (!hasAnyPass && maxK >= 3 && cells.some((x) => x.metrics.passAtK['3'] !== undefined)) return 3
  return maxK
}

const failing = (k: CheckResult) =>
  k.outcome.status === 'not run' || k.outcome.failed + k.outcome.errored > 0

/** A check's result in a cell: `not run`, `failed` for one try, else `1 of 4 · 2 not run`. */
export function checkCount(k: CheckResult, single: boolean): string {
  const o = k.outcome
  if (o.status === 'not run') return 'not run'
  const answered = o.passed + o.failed + o.errored
  const head =
    single && answered === 1
      ? o.failed
        ? 'failed'
        : o.errored
          ? "couldn't check"
          : 'passed'
      : `${o.passed} of ${answered}`
  const notes = [
    !single && o.errored ? `${o.errored} couldn't check` : '',
    o.notRun ? `${o.notRun} not run` : '',
  ].filter(Boolean)
  return [head, ...notes].join(' · ')
}

/** The check's first failure, less the `label: ` its row already shows. */
export function assertionOf(k: CheckResult): string {
  if (k.outcome.status !== 'ran' || !k.outcome.assertion) return ''
  const line = k.outcome.assertion.trim().split('\n')[0]?.trim() ?? ''
  return clip(
    line.startsWith(`${k.label}: `) ? line.slice(k.label.length + 2) : line,
    ASSERTION_MAX,
  )
}

/** Where the eval made the check's first failure, `evals/a.eval.ts:7`. */
export const atOf = (k: CheckResult) => (k.outcome.status === 'ran' ? (k.outcome.at ?? '') : '')

/** An error no check explains, by kind: a throw in the eval's body reads `error`. */
const ERROR_KIND: Record<CellError['kind'], string> = {
  assertion: 'error',
  judge: 'judge',
  timeout: 'timeout',
  aborted: 'canceled',
  infra: 'infra error',
  turn: 'turn error',
}

export const errorKind = (err: CellError) => ERROR_KIND[err.kind]

export const errorText = (err: CellError) =>
  `${clip(err.message, ASSERTION_MAX)}${err.trials > 1 ? ` (${plural(err.trials, 'trial')})` : ''}`

/** A baseline with no environment of its own is the baseline the variants change. */
const environmentOf = (cell: CellResult) =>
  cell.variant ?? (cell.environment === '-' ? 'baseline' : cell.environment)

/** Each cell's label: the parts that vary between them (harness, environment, sandbox). */
export function labeler(cells: CellResult[], parts: Array<'harness' | 'environment' | 'sandbox'>) {
  const vary = parts.filter((p) => {
    const of = (cell: CellResult) =>
      p === 'harness' ? cell.harness : p === 'environment' ? environmentOf(cell) : cell.sandbox
    return new Set(cells.map(of)).size > 1
  })
  const used = vary.length ? vary : parts.slice(0, 1)
  return (cell: CellResult) =>
    used
      .map((p) =>
        p === 'harness' ? cell.harness : p === 'environment' ? environmentOf(cell) : cell.sandbox,
      )
      .join(' · ')
}

const effectText = (c: Colors, effect: Effect | null): Text => {
  if (!effect) return t('')
  const paint = effect === 'better' ? c.green : effect === 'worse' ? c.red : c.dim
  return t(EFFECT[effect], paint)
}

const signedPoints = (x: number) => `${x >= 0 ? '+' : '−'}${Math.round(Math.abs(x) * 100)}`

/** `-v`: a variant's difference from its baseline and the interval its effect comes from. */
export function statsLine(cell: CellResult, cells: CellResult[]): string | null {
  const base = cells.find((x) => x.key === cell.vs)
  if (!base || !cell.interval) return null
  const rate = (x: CellResult) => (x.passed + x.failed ? x.passed / (x.passed + x.failed) : 0)
  return `difference ${signedPoints(rate(cell) - rate(base))} points, 95% interval ${signedPoints(cell.interval.low)}…${signedPoints(cell.interval.high)}`
}

/** The checks that failed or didn't run in some cell, a column per cell; the rest pass everywhere. */
function checkMatrix(
  c: Colors,
  cells: CellResult[],
  label: (cell: CellResult) => string,
  indent: number,
  width: number,
): string[] {
  const labels = [...new Set(cells.flatMap((x) => x.checks.map((k) => k.label)))]
  const shown = labels.filter((l) =>
    cells.some((x) => x.checks.some((k) => k.label === l && failing(k))),
  )
  if (!shown.length) return []
  const items: Item[] = [{ indent, cells: ['grader', ...cells.map((x) => t(label(x), c.dim))] }]
  for (const l of shown) {
    const row = cells.map((x) => {
      const k = x.checks.find((y) => y.label === l)
      if (!k) return t('–', c.dim)
      const count = checkCount(k, false)
      if (!failing(k)) return t(count)
      return t(count, k.outcome.status === 'not run' || !x.gated ? c.dim : c.red)
    })
    items.push({ indent, cells: [checkLabel(l), ...row] })
    const assertion = cells
      .map((x) => x.checks.find((y) => y.label === l))
      .map((k) => (k ? assertionOf(k) : ''))
      .find(Boolean)
    if (assertion) items.push({ indent: indent + 2, free: t(assertion, c.dim) })
  }
  const passed = labels.length - shown.length
  if (passed) items.push({ indent, free: t(`+${passed} more passed`, c.dim) })
  return table(items, width)
}

/**
 * `hasAnyPass`: whether the eval has an `any-pass` gate. `explained`: the cells whose errors the
 * per-trial breakdown already shows.
 */
type BodyOptions = { hasAnyPass: boolean; verbose: boolean; explained: Set<string> }

/**
 * A variant's comparison with its baseline beyond pass rate: `5× faster · judge "tidy" +0.12`. Only
 * the measures that hold; `verbose` adds the ones that only lean, each `(leans)`. A judged check
 * reads as its judge's score, not again as its pass rate.
 */
function versus(measures: readonly Measure[] | null, verbose: boolean): string {
  const shown = (measures ?? []).filter(
    (m) =>
      m.measure !== 'pass' &&
      (m.verdict === 'better' || m.verdict === 'worse' || (verbose && m.verdict === 'leans')),
  )
  const judged = new Set(shown.filter((m) => m.measure === 'judge').map((m) => m.label))
  return shown
    .filter((m) => m.measure !== 'check' || !judged.has(m.label))
    .map((m) => (m.verdict === 'leans' ? `${m.text} (leans)` : m.text))
    .join(' · ')
}

/** `+40 pts · helped`, `same · 5× faster`, or blank on a baseline row. */
function vsBaselineCell(
  c: Colors,
  cell: CellResult,
  cells: readonly CellResult[],
  verbose: boolean,
): Text {
  if (!cell.vs) return t('')
  const base = cells.find((x) => x.key === cell.vs)
  const pts =
    cell.metrics.passRate !== null && base?.metrics.passRate != null
      ? Math.round((cell.metrics.passRate - base.metrics.passRate) * 100)
      : null
  const delta = pts !== null && pts !== 0 ? `${pts > 0 ? '+' : '−'}${Math.abs(pts)} pts` : ''
  const effect = gatedEffect(c, cell)
  const extra = versus(cell.measures, verbose)
  const text = [delta, effect.text, extra].filter(Boolean).join(' · ')
  return text ? t(text, effect.paint) : t('')
}

/**
 * Per-cell rollup table: `variant`/`agent | pass rate | [pass^k | pass@k] | steps | tools | time |
 * cost / pass | [vs baseline]`, plus `-v` intervals, unexplained errors, and failed grader matrix.
 */
function cellMetricsTable(
  c: Colors,
  cells: CellResult[],
  label: (cell: CellResult) => string,
  head: 'variant' | 'agent',
  indent: number,
  o: BodyOptions,
): string[] {
  if (!cells.length) return []
  const maxK = Math.max(0, ...cells.map((x) => countedOf(x)))
  const showK = maxK >= 2
  const atK = showK ? pickPassAtK(cells, o.hasAnyPass) : 0
  const hasVs = cells.some((x) => x.vs !== null)
  const header: Row = {
    indent,
    cells: [
      head,
      t('pass rate', c.dim),
      ...(showK ? [t(`pass^${maxK}`, c.dim), t(`pass@${atK}`, c.dim)] : []),
      t('steps', c.dim),
      t('tools', c.dim),
      t('time', c.dim),
      t('cost / pass', c.dim),
      ...(hasVs ? [t('vs baseline', c.dim)] : []),
    ],
  }
  const items: Item[] = [header]
  for (const cell of cells) {
    const hasPass = cell.passed > 0
    const m = cell.metrics
    const passHat =
      showK && m.passHatK !== null && countedOf(cell) >= 2
        ? scorePercent(m.passHatK)
        : t('–', c.dim)
    const passAtVal = showK ? m.passAtK[String(atK)] : undefined
    const passAt = passAtVal !== undefined ? scorePercent(passAtVal) : t('–', c.dim)
    const costPerPass =
      hasPass && m.costPerSuccess !== null ? formatUsd(m.costPerSuccess) : t('–', c.dim)
    items.push({
      indent,
      cells: [
        label(cell),
        passRateCell(cell),
        ...(showK ? [passHat, passAt] : []),
        effortCell(c, m.passingSteps, m.steps, hasPass, formatCount),
        effortCell(c, m.passingToolCalls, m.toolCalls, hasPass, formatCount),
        effortCell(c, m.passingDurationMs, m.durationMs, hasPass, formatDuration),
        costPerPass,
        ...(hasVs ? [vsBaselineCell(c, cell, cells, o.verbose)] : []),
      ],
    })
    const stats = o.verbose ? statsLine(cell, cells) : null
    if (stats) items.push({ indent: indent + 2, free: t(stats, c.dim) })
    for (const err of o.explained.has(cell.key) ? [] : cell.errors) {
      items.push({
        indent: indent + 2,
        free: t(`${errorKind(err)}  ${errorText(err)}`, c.dim),
      })
    }
  }
  const labels = [
    ...cells.map(label),
    ...cells.flatMap((x) => x.checks.filter(failing).map((k) => checkLabel(k.label))),
  ]
  const width = Math.max(LABEL, ...labels.map((l) => indent + l.length))
  return [
    ...table(items, width),
    ...(cells.length > 1 ? checkMatrix(c, cells, label, indent, width) : []),
  ]
}

/** Measure a change: per-variant rollup table and failed grader matrix. */
function measureBody(c: Colors, cells: CellResult[], indent: number, o: BodyOptions): string[] {
  const label = labeler(cells, ['environment', 'sandbox'])
  return cellMetricsTable(c, cells, label, 'variant', indent, o)
}

/** Compare agents (or single-agent rollup): per-agent rollup table and failed grader matrix. */
function agentsBody(c: Colors, cells: CellResult[], indent: number, o: BodyOptions): string[] {
  const label = labeler(cells, ['harness', 'environment', 'sandbox'])
  return cellMetricsTable(c, cells, label, 'agent', indent, o)
}

/** Compare harnesses with environments: a heading per harness, its variants under it. */
function bothBody(c: Colors, cells: CellResult[], indent: number, o: BodyOptions): string[] {
  const harnessOf = labeler(cells, ['harness', 'sandbox'])
  const groups = new Map<string, CellResult[]>()
  for (const cell of cells)
    groups.set(harnessOf(cell), [...(groups.get(harnessOf(cell)) ?? []), cell])
  return [...groups].flatMap(([harness, group]) => [
    `${' '.repeat(indent)}${harness}`,
    ...measureBody(c, group, indent + 2, o),
  ])
}

/** Free-text answers shown per question; the rest are in the record. */
const ANSWERS_SHOWN = 3

function trialQuestionLines(c: Colors, q: TrialQuestionResult, indent: number): string[] {
  const pad = ' '.repeat(indent)
  const head = `${pad}${c.dim('question')}  ${clip(q.question, 100)}`
  const failed =
    q.error === null
      ? []
      : [`${pad}  ${c.yellow(`${q.failed} of ${q.asked} not answered: ${clip(q.error, 200)}`)}`]
  if (q.choices) {
    const tally = q.choices.map((t) => `${t.choice} ${t.n}`).join(' · ')
    return [head, `${pad}  ${tally}`, ...failed]
  }
  const shown = q.answers.slice(0, ANSWERS_SHOWN)
  const rows = table(
    shown.map((a) => ({
      indent: indent + 2,
      cells: [a.trial, clip(a.text.replace(/\s+/g, ' '), 100)],
    })),
  )
  const more = q.answers.length - shown.length
  const rest = more ? [`${pad}  ${c.dim(`${more} more: reeval query trial_answers`)}`] : []
  return [head, ...rows, ...rest, ...failed]
}

function questionLines(
  c: Colors,
  questions: Array<QuestionResult | TrialQuestionResult>,
  indent: number,
): string[] {
  if (!questions.length) return []
  const section = `${' '.repeat(indent)}${c.dim('questions (report-only)')}`
  const inner = indent + 2
  const rows = questions.flatMap((q) => {
    if (q.kind === 'trials') return trialQuestionLines(c, q, inner)
    const pad = ' '.repeat(inner)
    const head = `${pad}${c.dim('question')}  ${clip(q.question, 100)}`
    if (q.votes === 0 && q.error === null) {
      return [
        head,
        `${pad}  ${c.dim('no pairs to judge: trials that failed their checks are left out')}`,
      ]
    }
    if (q.rates.length === 0 && q.error === null) {
      return [
        head,
        `${pad}  ${c.dim(`${q.votes} ${q.votes === 1 ? 'vote' : 'votes'}, every one a tie`)}`,
      ]
    }
    const cuts = new Set(q.rates.map((r) => r.cut)).size > 1
    const qRows = table(
      q.rates.map((r) => ({
        indent: inner + 2,
        cells: [cuts ? `${r.name} (${r.cut})` : r.name, `won ${r.wins} of ${r.n}`],
      })),
    )
    const failed =
      q.error === null
        ? []
        : [`${pad}  ${c.yellow(`the model call failed: ${clip(q.error, 200)}`)}`]
    return [head, ...qRows, ...failed]
  })
  return [section, ...rows]
}

/**
 * Each observed name's tally: on its `observed` line with one cell, else a row per cell under it,
 * labeled as the cells table labels them.
 */
function observedLines(
  c: Colors,
  tallies: ObservedTally[],
  cells: CellResult[],
  indent: number,
): string[] {
  if (!tallies.length) return []
  const head = (name: string) => `${' '.repeat(indent)}${c.dim('observed')} ${clip(name, 40)}`
  if (cells.length <= 1) {
    return table(
      tallies.map((o, i) => ({
        indent,
        cells: [i ? '' : t('observed', c.dim), clip(o.name, 40), observedLine(o)],
      })),
    )
  }
  const label = labeler(cells, ['harness', 'environment', 'sandbox'])
  const byKey = new Map(cells.map((cell) => [cell.key, cell]))
  const names = [...new Set(tallies.map((o) => o.name))]
  return names.flatMap((name) => [
    head(name),
    ...table(
      tallies
        .filter((o) => o.name === name)
        .map((o) => {
          const cell = byKey.get(o.cell)
          return { indent: indent + 2, cells: [cell ? label(cell) : o.cell, observedLine(o)] }
        }),
    ),
  ])
}

/** Pooled per-cell metrics across a family's cases. */
function pooledMetrics(cases: CaseResult[], key: string) {
  let passed = 0
  let counted = 0
  const trials: CellResult['trialRows'] = []
  for (const k of cases) {
    const cell = k.cells.find((x) => x.key === key)
    if (!cell) continue
    passed += cell.passed
    counted += countedOf(cell)
    trials.push(...cell.trialRows.filter((tr) => tr.outcome === 'pass' || tr.outcome === 'fail'))
  }
  const passing = trials.filter((tr) => tr.outcome === 'pass')
  const stepsOf = (list: typeof trials) =>
    median(list.flatMap((tr) => (tr.steps !== null ? [tr.steps] : [])))
  const costs = trials.flatMap((tr) => (tr.costUsd !== null ? [tr.costUsd] : []))
  const totalCost = costs.length ? costs.reduce((a, b) => a + b, 0) : null
  return {
    passed,
    counted,
    passRate: counted ? passed / counted : null,
    steps: stepsOf(trials),
    passingSteps: stepsOf(passing),
    toolCalls: median(trials.map((tr) => tr.toolCalls)),
    passingToolCalls: median(passing.map((tr) => tr.toolCalls)),
    durationMs: median(trials.map((tr) => tr.durationMs)),
    passingDurationMs: median(passing.map((tr) => tr.durationMs)),
    costPerSuccess: passed > 0 && totalCost !== null ? totalCost / passed : null,
  }
}

/** A variant's effect, with the `minLift` its interval's low end fell short of, which fails it. */
function gatedEffect(
  c: Colors,
  environment: { effect: Effect | null; minLift: number | null; interval: Interval | null },
): Text {
  const effect = effectText(c, environment.effect)
  if (
    environment.minLift === null ||
    !environment.interval ||
    environment.interval.low >= environment.minLift
  )
    return effect
  const short = `not by minLift ${Math.round(environment.minLift * 100)}`
  return t(effect.text ? `${effect.text}, ${short}` : short, c.red)
}

/** `-v`: a variant's paired lift over the cases and its interval. */
const pairedStats = (p: PooledEnvironment) =>
  `paired over ${plural(p.pairs, 'case')}, 95% interval ${signedPoints(p.interval.low)}…${signedPoints(p.interval.high)} points`

/**
 * A family's variants pooled over its cases: per-cell rollup with pooled pass rate, effort,
 * cost / pass, and paired effect against baseline.
 */
function pooledBody(
  c: Colors,
  e: EvalResult,
  kind: Layout['kind'],
  verbose: boolean,
  indent: number,
): string[] {
  const cases = e.cases ?? []
  const pooled = e.pooled ?? []
  if (!pooled.length) return []
  const columns = [
    ...new Map(cases.flatMap((k) => k.cells).map((cell) => [cell.key, cell])).values(),
  ]
  const label = labeler(columns, ['harness', 'environment', 'sandbox'])
  const byKey = new Map(pooled.map((p) => [p.key, p]))
  const metricsByKey = new Map(columns.map((col) => [col.key, pooledMetrics(cases, col.key)]))
  const hasVs = columns.some((col) => byKey.has(col.key))
  const items: Item[] = [
    {
      indent,
      cells: [
        kind === 'agents' ? 'agent' : 'variant',
        t('pass rate', c.dim),
        t('steps', c.dim),
        t('tools', c.dim),
        t('time', c.dim),
        t('cost / pass', c.dim),
        ...(hasVs ? [t('vs baseline', c.dim)] : []),
      ],
    },
  ]
  for (const col of columns) {
    const p = byKey.get(col.key)
    const m = metricsByKey.get(col.key)
    if (!m) continue
    const hasPass = m.passed > 0
    const passText =
      m.counted > 0 && m.passRate !== null
        ? `${scorePercent(m.passRate)} (${m.passed}/${m.counted})`
        : 'not run'
    const base = col.vs ? metricsByKey.get(col.vs) : undefined
    let vs: Text = t('')
    if (p) {
      const pts =
        m.passRate !== null && base?.passRate != null
          ? Math.round((m.passRate - base.passRate) * 100)
          : null
      const delta = pts !== null && pts !== 0 ? `${pts > 0 ? '+' : '−'}${Math.abs(pts)} pts` : ''
      const effect = gatedEffect(c, p)
      const extra = versus(p.measures, verbose)
      const text = [delta, effect.text, extra].filter(Boolean).join(' · ')
      vs = text ? t(text, effect.paint) : t('')
    }
    items.push({
      indent,
      cells: [
        label(col),
        passText,
        effortCell(c, m.passingSteps, m.steps, hasPass, formatCount),
        effortCell(c, m.passingToolCalls, m.toolCalls, hasPass, formatCount),
        effortCell(c, m.passingDurationMs, m.durationMs, hasPass, formatDuration),
        hasPass && m.costPerSuccess !== null ? formatUsd(m.costPerSuccess) : t('–', c.dim),
        ...(hasVs ? [vs] : []),
      ],
    })
    if (p && verbose) items.push({ indent: indent + 2, free: t(pairedStats(p), c.dim) })
  }
  return table(items)
}

type Upstreams = NonNullable<CellResult['upstreams']>

/** `Anthropic 12 · Amazon Bedrock 3`: each upstream provider and how many calls it served, summed. */
function upstreamList(counts: Upstreams): string {
  const total = new Map<string, number>()
  for (const u of counts) total.set(u.provider, (total.get(u.provider) ?? 0) + u.calls)
  return [...total].map(([provider, calls]) => `${provider} ${calls}`).join(' · ')
}

/**
 * Which upstream providers a gateway said served each harness's calls and its judge's, a line per
 * harness, so a run OpenRouter spread over several shows it. None where the gateway named none.
 */
export function upstreamTexts(cells: CellResult[]): string[] {
  const by = new Map<string, { agent: Upstreams; judge: Upstreams }>()
  for (const cell of cells) {
    if (!cell.upstreams && !cell.judgeUpstreams) continue
    const seen = by.get(cell.harness) ?? { agent: [], judge: [] }
    seen.agent.push(...(cell.upstreams ?? []))
    seen.judge.push(...(cell.judgeUpstreams ?? []))
    by.set(cell.harness, seen)
  }
  return [...by].map(([harness, { agent, judge }]) => {
    const parts = [
      ...(agent.length ? [`served by ${upstreamList(agent)}`] : []),
      ...(judge.length ? [`judge served by ${upstreamList(judge)}`] : []),
    ]
    const label = by.size > 1 ? `${harness}  ` : ''
    return `${label}${parts.join('; ')}`
  })
}

const upstreamLines = (c: Colors, cells: CellResult[], indent: number): string[] =>
  upstreamTexts(cells).map((text) => `${' '.repeat(indent)}${c.dim(text)}`)

/**
 * One line pointing at the first capture whose page had page errors, and at the file that lists
 * them; the eval's other such captures are counted.
 */
export function pageErrorLines(c: Colors, cells: CellResult[], indent: number): string[] {
  const [first, ...rest] = cells.flatMap((cell) => cell.pageErrors ?? [])
  if (!first) return []
  const more = rest.length ? ` (+${plural(rest.length, 'more capture')})` : ''
  const head = `${plural(first.errors, 'page error')} in capture "${first.capture}"`
  return [`${' '.repeat(indent)}${c.yellow(head)} ${c.dim(`→ ${first.file}${more}`)}`]
}

/** Each trial's workspace that wasn't kept, or was kept without a file, once per reason. */
export const workspaceLines = (c: Colors, cells: CellResult[], indent: number): string[] =>
  [...new Set(cells.flatMap((cell) => cell.workspaceNotes ?? []))].map(
    (text) => `${' '.repeat(indent)}${c.yellow(text)}`,
  )

const nameOf = (e: Pick<EvalResult, 'group' | 'name' | 'template'>) =>
  [...e.group, e.template ?? e.name].join(' › ')

/** The eval's head: `✓`, `✗`, `·` or `–`, its name, and its gate status line. */
function headCells(c: Colors, e: EvalResult): Array<string | Text> {
  const s = standing(e)
  const paint = s === 'infra' ? c.yellow : s === 'skipped' || s === 'report' ? c.dim : undefined
  return [nameOf(e), t(gateStatusLine(e), paint)]
}

/** The eval's mark, as the run list's: `○` for one the run's interrupt canceled. */
const markOf = (c: Colors, e: EvalResult) => {
  if (e.outcome === 'canceled' && !e.todo && !e.notRun) return show(t('○', c.yellow))
  const s = standing(e)
  return show(t(MARK[s], s === 'pass' ? c.green : s === 'fail' ? c.red : c.dim))
}

/** Each eval's head line, the columns aligned across them. */
const heads = (c: Colors, evals: EvalResult[]) =>
  table(
    evals.map((e) => ({ indent: 0, cells: headCells(c, e) })),
    0,
  ).map((line, i) => {
    const e = evals[i]
    return e ? `${markOf(c, e)} ${line}` : line
  })

function trialResultText(c: Colors, a: ScoredTrial): Text {
  if (a.outcome === 'pass') return t('Pass', c.green)
  if (a.outcome === 'infra_error') return t('Infra error', c.yellow)
  if (a.outcome === 'skipped') return t('Skipped', c.dim)
  if (a.error?.kind === 'aborted') return t('Canceled', c.yellow)
  if (a.failedGrader) return t(`Fail: ${clip(a.failedGrader, 32)}`, c.red)
  return t('Fail', c.red)
}

const COMPACT_TRIALS = 8

/**
 * Per-trial breakdown table (`trial | result | what happened | steps | tools | time | cost`),
 * grouped by cell when an eval has multiple target cells, with `full: true` on `EvalError`
 * stack frames so `status.ts` can show them to `-v` and agent mode while keeping plain compact.
 */
export function trialBreakdownEntries(
  c: Colors,
  e: EvalResult,
  cells: CellResult[],
  verbose: boolean,
  indent = 2,
): Array<{ text: string; full?: true; compact?: true; capped?: true }> {
  const byKey = new Map(cells.map((cell) => [cell.key, cell]))
  const targetKeys = [...new Set(e.scored.map((a) => a.cell))]
  const targetCellsList = targetKeys
    .map((k) => byKey.get(k))
    .filter((x): x is CellResult => x !== undefined)
  const label = labeler(targetCellsList, ['harness', 'environment', 'sandbox'])
  const cellLabel = (key: string) => {
    const cell = byKey.get(key)
    return cell ? label(cell) : key
  }
  const multipleCells = targetKeys.length > 1
  const out: Array<{ text: string; full?: true; compact?: true; capped?: true }> = []
  const notRun = notRunCases(e)
  if (notRun.length) {
    for (const line of table(
      notRun.map((lbl) => ({ indent, cells: [lbl, t('not run', c.dim)] })),
      0,
    )) {
      out.push({ text: line })
    }
  }
  for (const key of targetKeys) {
    const group = e.scored.filter((a) => a.cell === key)
    const hasProblem = group.some((a) => a.outcome !== 'pass' || a.failure !== null)
    if (!verbose && multipleCells && !hasProblem) continue
    const filtered =
      !verbose && group.length > COMPACT_TRIALS
        ? group.filter((a) => a.outcome !== 'pass' || a.failure !== null)
        : group
    const hiddenFailed = !verbose ? Math.max(0, filtered.length - COMPACT_TRIALS) : 0
    const hiddenPassed = group.length - filtered.length
    if (!filtered.length) continue
    if (multipleCells) {
      out.push({ text: `${' '.repeat(indent)}${c.dim(`trials · ${cellLabel(key)}`)}` })
    }
    const severalPerCase = filtered.some((a) => a.case !== null && a.n > 1)
    type TaggedItem = Item & { full?: true; compact?: true; capped?: true }
    const items: TaggedItem[] = [
      {
        indent,
        cells: [
          t('trial', c.dim),
          t('result', c.dim),
          t('what happened', c.dim),
          t('steps', c.dim),
          t('tools', c.dim),
          t('time', c.dim),
          t('cost', c.dim),
        ],
      },
    ]
    for (let idx = 0; idx < filtered.length; idx++) {
      const a = filtered[idx]!
      const overflow: Pick<TaggedItem, 'full' | 'capped'> =
        !verbose && idx >= COMPACT_TRIALS ? { full: true, capped: true } : {}
      const id =
        a.case !== null ? (severalPerCase ? `#${a.case} · #${a.n}` : `#${a.case}`) : `#${a.n}`
      const what = a.outcome === 'pass' ? '' : clip(a.whatHappened, ASSERTION_MAX)
      items.push({
        indent,
        ...overflow,
        cells: [
          id,
          trialResultText(c, a),
          what,
          a.steps !== null ? formatCount(a.steps) : t('–', c.dim),
          formatCount(a.toolCalls),
          formatDuration(a.durationMs),
          a.costUsd !== null ? formatUsd(a.costUsd) : t('–', c.dim),
        ],
      })
      if (a.outcome !== 'pass' && a.whatHappened.length > ASSERTION_MAX) {
        items.push({ indent: indent + 2, ...overflow, free: t(a.whatHappened, c.dim) })
      }
      if (a.failure) {
        const f = failureFacts(a.failure)
        for (const text of [...f.meta, f.turn]) {
          items.push({ indent: indent + 2, ...overflow, free: t(clip(text, ASSERTION_MAX), c.dim) })
        }
        for (const text of f.frames) {
          items.push({
            indent: indent + 2,
            ...overflow,
            free: t(clip(text, ASSERTION_MAX), c.dim),
            ...(a.failure.name ? {} : { full: true }),
          })
        }
      }
      for (const k of a.failedChecks) {
        if (!k.at) continue
        items.push({ indent: indent + 2, ...overflow, free: t(location(k.at), c.dim) })
      }
    }
    const hiddenParts = [
      hiddenFailed > 0 ? `${hiddenFailed} more failed` : '',
      hiddenPassed > 0 ? `${hiddenPassed} passed` : '',
    ].filter(Boolean)
    if (hiddenParts.length) {
      items.push({
        indent,
        free: t(`+${hiddenParts.join(' · ')} (-v)`, c.dim),
        ...(hiddenFailed > 0 ? { compact: true, capped: true } : {}),
      })
    }
    const rendered = table(items, 0)
    for (let i = 0; i < rendered.length; i++) {
      const item = items[i]
      out.push({
        text: rendered[i]!,
        ...(item?.full ? { full: true } : {}),
        ...(item?.compact ? { compact: true } : {}),
        ...(item?.capped ? { capped: true } : {}),
      })
    }
  }
  return out
}

/**
 * Per-trial breakdown table (`trial | result | what happened | steps | tools | time | cost`),
 * grouped by cell when an eval has multiple target cells. Includes thrown-task details and check
 * locations under failing rows.
 */
export function trialBreakdownLines(
  c: Colors,
  e: EvalResult,
  cells: CellResult[],
  verbose: boolean,
  indent = 2,
): string[] {
  return trialBreakdownEntries(c, e, cells, verbose, indent)
    .filter((x) => (verbose ? !x.compact : !x.full))
    .map((x) => x.text)
}

/**
 * Per-cell rollup table (variants, agents, pooled family, or multi-trial/failing single cell) and
 * failed grader matrix.
 */
export function environmentLines(
  c: Colors,
  e: EvalResult,
  verbose: boolean,
  explained: Set<string>,
  indent: number,
): string[] {
  const shape = layout(e.across, e.family, false)
  const all = e.cells ?? (e.cases ?? []).flatMap((k) => k.cells)
  const cells = [...new Map(all.map((cell) => [cell.key, cell])).values()]
  const o: BodyOptions = {
    hasAnyPass: e.gates.some((g) => g.kind === 'any-pass'),
    verbose,
    explained,
  }
  if (e.family) return pooledBody(c, e, shape.kind, verbose, indent)
  if (shape.kind === 'measure') return measureBody(c, cells, indent, o)
  if (shape.kind === 'both') return bothBody(c, cells, indent, o)
  if (shape.kind === 'agents') return agentsBody(c, cells, indent, o)
  if (cells.length === 1 && (e.outcome !== 'pass' || verbose || (cells[0]?.trials ?? 0) >= 2)) {
    return agentsBody(c, cells, indent, o)
  }
  return []
}

/**
 * The lines under an eval's head: per-cell rollup table, per-trial breakdown on miss/`-v`,
 * then notes, `questions (report-only)`, and observations.
 */
function evalBody(c: Colors, e: EvalResult, verbose: boolean): { lines: string[]; loose: boolean } {
  if (e.todo || e.notRun || e.outcome === 'skipped') return { lines: [], loose: false }
  const all = e.cells ?? (e.cases ?? []).flatMap((k) => k.cells)
  const cells = [...new Map(all.map((cell) => [cell.key, cell])).values()]
  const rows =
    expands(e, verbose) || notRunCases(e).length ? trialBreakdownLines(c, e, cells, verbose, 2) : []
  const explained = new Set(rows.length ? e.scored.map((a) => a.cell) : [])
  const environments = environmentLines(c, e, verbose, explained, 2)
  const extras = [
    ...questionLines(c, e.questions, 2),
    ...(e.family ? [] : observedLines(c, e.observations, cells, 2)),
  ]
  return {
    lines: [
      ...environments,
      ...rows,
      ...upstreamLines(c, all, 2),
      ...pageErrorLines(c, all, 2),
      ...workspaceLines(c, all, 2),
      ...extras,
    ],
    loose: environments.length + rows.length + extras.length > 0,
  }
}

/** One eval's block: its head, then the lines under it. */
export function evalBlock(c: Colors, e: EvalResult, verbose = false): string[] {
  return [heads(c, [e])[0] ?? '', ...evalBody(c, e, verbose).lines]
}

/**
 * `3 evals · 1 passed · 1 failed gate (allPass) · 1 report-only`: the run's errors outside any
 * eval first, then the evals that didn't count, zeros left out.
 */
export function tallyLine(c: Colors, tally: SuiteResult['tally']): string {
  if (!tally.evals && !tally.errors) return 'no evals ran'
  const paint = { red: c.red, green: c.green, yellow: c.yellow, dim: c.dim }
  return tallyParts(tally)
    .map((p) => (p.tone ? paint[p.tone](p.text) : p.text))
    .join(c.dim(' · '))
}

/**
 * Every eval's block in file-path order, then source order, their heads in one aligned table; a
 * blank line around each with more than case rows under it.
 */
export function renderBlocks(suite: SuiteResult, opts: RenderOptions): string[] {
  const c = colors(opts.color)
  const evals = suite.files.flatMap((f) => [...f.evals].sort((a, b) => a.order - b.order))
  const lines = heads(c, evals)
  const blocks = evals.map((e, i) => ({ head: lines[i] ?? '', ...evalBody(c, e, opts.verbose) }))
  const out: string[] = []
  blocks.forEach((block, i) => {
    const prev = blocks[i - 1]
    if (prev && (prev.loose || block.loose)) out.push('')
    out.push(block.head, ...block.lines)
  })
  return out
}

/**
 * A run's result: its errors outside any eval, its blocks, then the tally and the remarks, which
 * come from the record and the history.
 */
export function render(
  suite: SuiteResult,
  remarks: RunRemarks | null,
  opts: RenderOptions,
): string[] {
  const c = colors(opts.color)
  const blocks = renderBlocks(suite, opts)
  return [
    ...suite.errors.flatMap((error) => [c.red(`error: ${error}`), '']),
    ...blocks,
    ...(blocks.length ? [''] : []),
    ...(opts.notes ?? []),
    tallyLine(c, suite.tally),
    ...remarkLines(c, suite, remarks, opts.verbose),
  ]
}
