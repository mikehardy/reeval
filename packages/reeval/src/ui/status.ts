// `reeval run`'s results as a status list: one row per eval, grouped under its file, each with
// `✓`, `✗`, `·` or `–`, its name, its pass summary and gate status line (`../view/gate-display.ts`),
// per-cell rollup table, per-trial breakdown, questions (report-only), observations, and remarks.

import stringWidth from 'string-width'
import type { RunRecord } from '../history/types.ts'
import { clip, formatDuration, plural } from '../text.ts'
import type { ErrorKind } from '../types.ts'
import { formatCost, runCost } from '../view/cost.ts'
import { gateStatusLine, gateSummary, standing, tallyParts } from '../view/gate-display.ts'
import { formatUsage } from '../view/model.ts'
import { type ObservedTally, observedLine } from '../view/observations.ts'
import type { Remark, RunRemarks } from '../view/remarks.ts'
import type {
  CellError,
  CellResult,
  EvalResult,
  QuestionResult,
  SuiteResult,
} from '../view/suite.ts'
import { colors } from './colors.ts'
import { checkLabel, environmentLines, trialBreakdownEntries, upstreamTexts } from './layout.ts'
import { shownRemarks } from './remarks.ts'
import { expands, failureFacts, location, notRunCases } from './target.ts'

/** `failing`: still running, with a run that already failed; its outcome isn't decided yet. */
export type StatusIcon =
  | 'queued'
  | 'running'
  | 'failing'
  | 'pass'
  | 'fail'
  | 'observe'
  | 'skipped'
  | 'canceled'

/**
 * A status glyph before a detail line's text: `spin` is a trial reeval is waiting on (the
 * interactive list animates it), `fail` a red `✗`, `miss` a dim one (a failure that doesn't fail
 * the eval, such as a compare's baseline), `error` a red `✗` for a timeout or infra error.
 */
export type DetailMark = 'spin' | 'pass' | 'fail' | 'miss' | 'error' | 'queued' | 'skipped'

/** A detail line: its depth under the row, and how it's painted. */
export type DetailLine = {
  depth: 0 | 1 | 2
  text: string
  tone?: 'dim' | 'red' | 'heading'
  mark?: DetailMark
  /** Dimmed after the text, past a ` · `. */
  note?: string
  /**
   * `full`: only with `-v`, or once the interactive list's open eval is opened again (file
   * excerpts, snapshot paths, a remark's whole sentence). `compact`: only without them (its short
   * form).
   */
  only?: 'compact' | 'full'
  /**
   * Its part in a case table: the heading, a case's row, or the count of the cases the compact
   * detail leaves out. The interactive list shows its own number of case rows and no count.
   */
  cases?: 'head' | 'row' | 'more'
  /**
   * A case row past the compact detail's eight, or their count, without `-v`: a full detail that
   * isn't `-v` (`--ui agent`'s) still leaves the rows out and prints the count.
   */
  capped?: boolean
}

/** The lines a detail shows, compact or `full`. */
export const shownDetail = (lines: DetailLine[], full: boolean, capped = false): DetailLine[] =>
  lines.filter((l) =>
    capped && l.capped ? l.only === 'compact' : !l.only || (l.only === 'full') === full,
  )

export type StatusRow = {
  /** The eval's id, or the family's. */
  id: string
  name: string
  icon: StatusIcon
  /** `86% ≥ 80%`, `4/5 trials at 100%, worst 70%`, `2 of 4 trials done`, `skipped`. */
  summary: string
  /** `regression(1)`, the target the summary is judged against, painted dim after it. */
  target?: string
  /** Its cases cost it its target or a task threw, so a list printed once shows its detail. */
  missed?: boolean
  detail: DetailLine[]
  /** It has remarks, under `Worth knowing:`, which a list printed once shows even on a pass. */
  remarks: number
  /** A compare, whose detail (the baseline and its variants) a list printed once always shows. */
  compare: boolean
  /** An eval whose target doesn't block, with answers (questions, `c.observe`), which a list printed once shows. */
  answers?: boolean
  /** An oracle-mode eval row: shows per-oracle pass/fail details even when all oracles pass. */
  oracle?: boolean
}

export type StatusFile = { path: string; rows: StatusRow[] }

export type StatusList = {
  files: StatusFile[]
  /** Errors outside any eval: an eval file that didn't load, a stray rejection. */
  errors: string[]
  /** `Done in 1m 05s · 3 evals · 2 passed · 1 failed gate (allPass) · 232k in · 3,026 out`. */
  done: string
  /** Incomplete, budget and interrupted notes, then where the results are. */
  notes: string[]
  /** Concerns the cap left out of the eval details. */
  hiddenRemarks: number
}

const ERROR_VERB: Record<ErrorKind | 'turn', string> = {
  assertion: 'failed',
  timeout: 'timed out',
  aborted: 'canceled',
  infra: 'hit an infrastructure error',
  judge: 'could not be judged',
  turn: 'ended a turn with an error',
}

const MESSAGE_LINES = 4
const LINE_MAX = 160

/** `cursor (composer-2.5)`, from the record's cell. */
function harnessLabel(record: RunRecord, cell: CellResult): string {
  const model = record.evals
    .flatMap((e) => e.cells)
    .find((c) => c.key === cell.key && c.harness === cell.harness)?.agent.model
  return model && model !== cell.harness ? `${cell.harness} (${model})` : cell.harness
}

/** The cells an eval's outcome reads: the gated ones, or every cell of a study. */
function deciding(cells: CellResult[]): CellResult[] {
  const gated = cells.filter((c) => c.gated)
  return gated.length ? gated : cells
}

const cellsOf = (e: EvalResult): CellResult[] => e.cells ?? (e.cases ?? []).flatMap((k) => k.cells)

const padColumns = (text: string, width: number) =>
  `${text}${' '.repeat(Math.max(0, width - stringWidth(text)))}`

/** Rows of cells padded to one column each, two spaces apart, measured in terminal columns. */
export function columns(rows: string[][]): string[] {
  const widths = rows[0]?.map((_, i) => Math.max(...rows.map((r) => stringWidth(r[i] ?? '')))) ?? []
  return rows.map((r) =>
    r
      .map((cell, i) => padColumns(cell, widths[i] ?? 0))
      .join('  ')
      .trimEnd(),
  )
}

/**
 * A compare's environments as `reeval show` prints them, each listing the errors of its cells not in
 * `explained`.
 */
const compareLines = (e: EvalResult, verbose: boolean, explained: Set<string>): DetailLine[] =>
  environmentLines(colors(false), e, verbose, explained, 2).map((text) => ({
    depth: 0,
    text: text.slice(2),
  }))

/** A message's first lines, without the label it repeats or a command's empty output headings. */
function messageLines(text: string, label = '', max = LINE_MAX): string[] {
  const own = label && text.startsWith(`${label}: `) ? text.slice(label.length + 2) : text
  return own
    .split('\n')
    .map((l) => l.trimEnd())
    .filter((l) => l.trim() && !/^--- (stderr|stdout) ---$/.test(l.trim()))
    .slice(0, MESSAGE_LINES)
    .map((l) => clip(l, max))
}

/**
 * What the trial rows can't show of the errors no failed check explains: a turn's error, and the
 * whole of an error that runs over several lines. Never clipped: their remedy is often last.
 */
function errorLines(cells: CellResult[], failedEval: boolean): DetailLine[] {
  const by = new Map<string, CellError & { n: number }>()
  for (const c of cells) {
    for (const err of c.errors) {
      const key = `${err.kind}\n${err.message}`
      const e = by.get(key) ?? { ...err, n: 0 }
      e.n += err.trials
      by.set(key, e)
    }
  }
  const shown = [...by.values()].filter(
    (e) =>
      e.kind === 'turn' ||
      (!e.failure && e.kind !== 'assertion' && e.message.trim().includes('\n')),
  )
  return shown.flatMap((e) => {
    const fail = e.kind === 'assertion'
    const mark = e.kind === 'aborted' ? 'skipped' : !failedEval ? 'miss' : fail ? 'fail' : 'error'
    const tone = fail || !failedEval ? 'dim' : 'red'
    return [
      { depth: 0, mark, text: `${plural(e.n, 'trial')} ${ERROR_VERB[e.kind]}` } as const,
      ...messageLines(e.message, '', Number.POSITIVE_INFINITY).map(
        (text) => ({ depth: 1, text, tone }) as const,
      ),
      ...(e.failure ? failureLines(e.failure) : []),
    ]
  })
}

/**
 * Per-trial breakdown as `reeval show` prints it (`layout.ts`'s `trialBreakdownLines`),
 * converted to `DetailLine[]`.
 */
const trialDetail = (e: EvalResult, cells: CellResult[], verbose: boolean): DetailLine[] =>
  trialBreakdownEntries(colors(false), e, cells, verbose, 2).map((entry) => ({
    depth: 0,
    text: entry.text.slice(2),
    ...(entry.full ? { only: 'full' as const } : entry.compact ? { only: 'compact' as const } : {}),
    ...(entry.capped ? { capped: true } : {}),
  }))

/**
 * What the task threw, under its reason: an `EvalError`'s meta as `key: value`, the turn it
 * threw after, and its stack's frames in the project, which an `EvalError` shows only in full.
 */
function failureLines(f: NonNullable<CellError['failure']>): DetailLine[] {
  const facts = failureFacts(f)
  const meta = facts.meta.map(
    (text) => ({ depth: 2, text: clip(text, LINE_MAX), tone: 'dim' }) as const,
  )
  const frames = facts.frames.map(
    (text) => ({ depth: 2, text, tone: 'dim', ...(f.name ? {} : { only: 'full' }) }) as const,
  )
  return [...meta, { depth: 2, text: facts.turn, tone: 'dim' }, ...frames]
}

/** `"npm test" passed on try 2 of 3.`: a check that needed its `c.exec` retries is flaky. */
function retriedLines(cells: CellResult[]): string[] {
  const seen = new Set<string>()
  return cells.flatMap((c) =>
    c.checks.flatMap((k) => {
      if (!k.retried || seen.has(k.label)) return []
      seen.add(k.label)
      return [`"${checkLabel(k.label)}" ${k.retried}.`]
    }),
  )
}

function pageErrorNotes(cells: CellResult[]): string[] {
  const [first, ...rest] = cells.flatMap((c) => c.pageErrors ?? [])
  if (!first) return []
  const more = rest.length ? ` (+${plural(rest.length, 'more capture')})` : ''
  return [
    `${plural(first.errors, 'page error')} in capture "${first.capture}" → ${first.file}${more}`,
  ]
}

/**
 * `Worth knowing:` on the line itself when there's one remark or note, else as a heading over
 * them. A remark with a short form (`brief`) gives it, and its whole sentence in the full detail.
 */
function remarkLines(remarks: Remark[], notes: string[]): DetailLine[] {
  const items = [
    ...remarks.map((r) => {
      const full = r.fix.edit
        ? `${r.text} Fix at ${location(r.fix.at)}: ${r.fix.edit}.`
        : `${r.text} At ${location(r.fix.at)}.`
      return { full, compact: r.brief ?? full }
    }),
    ...notes.map((text) => ({ full: text, compact: text })),
  ]
  if (!items.length) return []
  const one = items.length === 1
  const lines: DetailLine[] = one ? [] : [{ depth: 0, text: 'Worth knowing:', tone: 'heading' }]
  const depth = one ? 0 : 1
  const lead = one ? 'Worth knowing: ' : ''
  for (const { full, compact } of items) {
    if (compact === full) lines.push({ depth, text: `${lead}${full}` })
    else {
      lines.push({ depth, text: `${lead}${compact}`, only: 'compact' })
      lines.push({ depth, text: `${lead}${full}`, only: 'full' })
    }
  }
  return lines
}

/** A compare's failures are told apart by environment: `the baseline`, or the variant's name. */
const environmentOf = (c: CellResult) =>
  c.baseline ? 'the baseline' : (c.variant ?? c.environment)

const nameOf = (e: Pick<EvalResult, 'group' | 'name' | 'template'>) =>
  [...e.group, e.template ?? e.name].join(' › ')

function iconOf(e: EvalResult): StatusIcon {
  if (e.outcome === 'canceled' && !e.todo && !e.notRun) return 'canceled'
  const s = standing(e)
  if (s === 'skipped') return 'skipped'
  return s === 'report' || s === 'infra' ? 'observe' : s
}

/** Per-oracle verification lines for an oracle-mode eval. */
function oracleLines(cells: CellResult[]): DetailLine[] {
  const envs = new Set(cells.map((c) => c.environment)).size > 1
  return cells.flatMap((c): DetailLine[] => {
    const o = c.oracle
    if (!o) return []
    const label =
      envs && c.environment !== '-' ? `oracle:${o.name} (${c.environment})` : `oracle:${o.name}`
    const checks = c.oracleChecks ?? []
    const failed = checks.find((x) => !x.passed)
    if (c.outcome === 'pass') {
      const note =
        o.expect === 'pass' ? 'passed' : `failed as expected, caught by ${o.expect.fail.join(', ')}`
      return [{ depth: 0, mark: 'pass', text: label, note }]
    }
    if (c.outcome === 'infra_error') {
      return [{ depth: 0, mark: 'error', text: label, note: 'infra error', tone: 'red' }]
    }
    const reason =
      c.errors[0]?.message.split('\n')[0] ??
      (failed?.missedBy?.length
        ? `not caught by ${failed.missedBy.join(', ')}`
        : o.expect === 'pass'
          ? 'failed'
          : 'did not fail as expected')
    return [{ depth: 0, mark: 'fail', text: label, note: reason, tone: 'red' }]
  })
}

export function evalRow(
  record: RunRecord,
  e: EvalResult,
  remarks: Remark[],
  verbose = false,
  host?: string,
): StatusRow {
  const cells = cellsOf(e)
  const decide = deciding(cells)
  const ran = decide.reduce((n, c) => n + c.passed + c.failed + c.infraError, 0)
  const oracleCells = cells.filter((c) => c.oracle)
  const isOracleRow = Boolean(record.oracle) || oracleCells.length > 0
  if (isOracleRow) {
    if (!oracleCells.length && !e.todo && !e.notRun && e.outcome === 'skipped') {
      return {
        id: e.id,
        name: nameOf(e),
        icon: 'skipped',
        summary: 'no oracle',
        detail: remarkLines(remarks, []),
        remarks: remarks.length,
        compare: false,
      }
    }
    const oracleWarnings = [
      ...new Set(
        oracleCells.flatMap((c) => (c.oracleChecks ?? []).flatMap((x) => x.warnings ?? [])),
      ),
    ]
    const notes = ran
      ? [
          ...oracleWarnings,
          ...retriedLines(decide),
          ...pageErrorNotes(decide),
          ...new Set(cells.flatMap((c) => c.workspaceNotes ?? [])),
          ...upstreamTexts(cells),
        ]
      : []
    const failedOracleCells = oracleCells.filter((c) => c.outcome !== 'pass')
    const passedCount = oracleCells.filter((c) => c.outcome === 'pass').length
    const failedEval = iconOf(e) === 'fail'
    const detail = ran
      ? [
          ...oracleLines(oracleCells),
          ...(failedOracleCells.length ? errorLines(failedOracleCells, failedEval) : []),
          ...(failedEval ? snapshotLines(failedOracleCells, host) : []),
          ...remarkLines(remarks, notes),
        ]
      : remarkLines(remarks, [])
    return {
      id: e.id,
      name: nameOf(e),
      icon: iconOf(e),
      summary: oracleCells.length
        ? `${passedCount}/${plural(oracleCells.length, 'oracle')} as expected`
        : gateSummary(e),
      ...(failedOracleCells.length ? { missed: true } : {}),
      detail,
      remarks: remarks.length + notes.length,
      compare: false,
      oracle: oracleCells.length > 0,
    }
  }
  const compare = cells.some((c) => c.baseline)
  const multiCell = new Set(cells.map((c) => c.key)).size > 1
  const failedEval = iconOf(e) === 'fail'
  const rowsShown = expands(e, verbose) || notRunCases(e).length > 0
  const target = cells.filter((c) => e.scored.some((a) => a.cell === c.key))
  const explained = new Set(rowsShown ? target.map((c) => c.key) : [])
  const notes = ran
    ? [
        ...retriedLines(decide),
        ...pageErrorNotes(decide),
        ...new Set(cells.flatMap((c) => c.workspaceNotes ?? [])),
        ...upstreamTexts(cells),
      ]
    : []
  const answers = [
    ...questionLines(e.questions ?? []),
    ...observedLines(e.observations ?? [], cells, (c) =>
      compare ? environmentOf(c) : harnessLabel(record, c),
    ),
  ]
  const detail = ran
    ? [
        ...compareLines(e, verbose, explained),
        ...(rowsShown ? trialDetail(e, cells, verbose) : []),
        ...(rowsShown ? errorLines(compare ? target : decide, failedEval) : []),
        ...(failedEval ? snapshotLines(cells, host) : []),
        ...answers,
        ...remarkLines(remarks, notes),
      ]
    : remarkLines(remarks, [])
  const summary = gateSummary(e)
  const gateLine = gateStatusLine(e)
  const judged =
    !e.todo &&
    !e.notRun &&
    e.outcome !== 'skipped' &&
    e.outcome !== 'canceled' &&
    gateLine !== summary
  return {
    id: e.id,
    name: nameOf(e),
    icon: iconOf(e),
    summary,
    ...(judged ? { target: gateLine } : {}),
    ...(!compare && expands(e, false) ? { missed: true } : {}),
    detail,
    remarks: remarks.length + notes.length,
    compare: compare || multiCell,
    ...(ran && answers.length && !e.gated ? { answers: true } : {}),
  }
}

/** Rows of `[label, text]` at `depth`, the labels padded to one column. */
const aligned = (
  depth: DetailLine['depth'],
  rows: Array<readonly [string, string]>,
): DetailLine[] => {
  const w = Math.max(0, ...rows.map(([label]) => label.length))
  return rows.map(([label, text]) => ({ depth, text: `${label.padEnd(w)}  ${text}` }))
}

/** Each eval-level question answer (report-only). */
function questionLines(questions: QuestionResult[]): DetailLine[] {
  if (!questions.length) return []
  return [
    { depth: 0, text: 'Questions (report-only):', tone: 'heading' },
    ...questions.flatMap((q): DetailLine[] => {
      if (q.mode === 'freeform') {
        const head = {
          depth: 1,
          text: `Question: ${clip(q.question, 100)}`,
          tone: 'heading',
        } as const
        if (q.error !== undefined) {
          return [
            head,
            { depth: 2, text: `error: ${clip(q.error, 200)} (outcomes unchanged)`, tone: 'red' },
          ]
        }
        return [head, { depth: 2, text: clip(q.answer.replace(/\s+/g, ' ').trim(), 160) }]
      }
      const decided = q.pairs.filter((p) => p.verdict !== 'inconsistent').length
      const inconsistent = q.pairs.length - decided
      const stats = `${decided} decided${inconsistent ? `, ${inconsistent} inconsistent` : ''}`
      const head = {
        depth: 1,
        text: `Question: ${clip(q.question, 100)} (pairwise · ${stats})`,
        tone: 'heading',
      } as const
      if (q.pairs.length === 0 && q.error === undefined) {
        return [head, { depth: 2, text: 'No pairs to compare.', tone: 'dim' }]
      }
      return [
        head,
        ...aligned(
          2,
          q.summary.map(
            (s) =>
              [
                `${s.agentId} · ${s.baseline} vs ${s.variant}`,
                `${s.wins} ${s.wins === 1 ? 'win' : 'wins'} · ${s.losses} ${s.losses === 1 ? 'loss' : 'losses'} · ${s.ties} ${s.ties === 1 ? 'tie' : 'ties'}${s.inconsistent ? ` · ${s.inconsistent} inconsistent` : ''}`,
              ] as const,
          ),
        ),
        ...(q.error === undefined
          ? []
          : [
              {
                depth: 2,
                text: `error: ${clip(q.error, 200)} (outcomes unchanged)`,
                tone: 'red',
              } as const,
            ]),
      ]
    }),
  ]
}

/** Where a failed eval's first failed trial's final workspace snapshot is, to open it. */
function snapshotLines(cells: CellResult[], host?: string): DetailLine[] {
  const [first, ...others] = cells.flatMap((c) => c.snapshots ?? [])
  if (!first) return []
  const more = others.length ? ` (+${others.length} more in summary.md)` : ''
  return [{ depth: 0, text: `Snapshot: ${onHost(first, host)}${more}`, tone: 'dim', only: 'full' }]
}

/** What `c.observe` recorded, each name's tally on one line, or a line per cell under it. */
function observedLines(
  tallies: ObservedTally[],
  cells: CellResult[],
  label: (c: CellResult) => string,
): DetailLine[] {
  if (!tallies.length) return []
  const byKey = new Map(cells.map((c) => [c.key, c]))
  const perCell = new Set(tallies.map((t) => t.cell)).size > 1
  const width = Math.max(...tallies.map((t) => clip(t.name, 40).length))
  const lines: DetailLine[] = [{ depth: 0, text: 'Observed:', tone: 'heading' }]
  if (!perCell) {
    for (const t of tallies) {
      lines.push({ depth: 1, text: `${clip(t.name, 40).padEnd(width)}  ${observedLine(t)}` })
    }
    return lines
  }
  for (const name of new Set(tallies.map((t) => t.name))) {
    lines.push({ depth: 1, text: clip(name, 40) })
    const rows = tallies
      .filter((t) => t.name === name)
      .map((t) => {
        const cell = byKey.get(t.cell)
        return [cell ? label(cell) : t.cell, observedLine(t)] as const
      })
    const w = Math.max(...rows.map(([who]) => who.length))
    for (const [who, line] of rows) lines.push({ depth: 2, text: `${who.padEnd(w)}  ${line}` })
  }
  return lines
}

/** `3 evals · 2 passed · 1 failed gate (allPass)`, from the suite's tally. */
export const tallyText = (suite: SuiteResult): string =>
  tallyParts(suite.tally)
    .map((p) => p.text)
    .join(' · ')

export type ListInput = {
  record: RunRecord
  suite: SuiteResult
  remarks: RunRemarks | null
  verbose: boolean
  /** Trials the run planned that this resume's filters left out. */
  notRun?: number
  /** The host the run is on, when it isn't this one: the paths the list names are there. */
  host?: string
}

/** `Oracles: 3 of 4 as expected · 1 without oracle`, from the suite's oracle cells. */
function oracleTallyText(suite: SuiteResult): string {
  const evals = suite.files.flatMap((f) => f.evals)
  const oracleCells = evals.flatMap((e) => cellsOf(e).filter((c) => c.oracle))
  const withoutOracle = evals.filter(
    (e) => cellsOf(e).every((c) => !c.oracle) && e.outcome === 'skipped' && !e.todo && !e.notRun,
  ).length
  const parts: string[] = []
  if (oracleCells.length) {
    const passed = oracleCells.filter((c) => c.outcome === 'pass').length
    parts.push(`Oracles: ${passed} of ${oracleCells.length} as expected`)
  }
  if (withoutOracle) {
    parts.push(`${withoutOracle} without oracle`)
  }
  return parts.join(' · ')
}

export function statusList(input: ListInput): StatusList {
  const { record, suite } = input
  const { shown, hidden } = shownRemarks(input.remarks?.remarks ?? [], suite.runId, input.verbose)
  const files = suite.files.map((f) => ({
    path: f.path,
    rows: f.evals.map((e) =>
      evalRow(
        record,
        e,
        shown.filter((r) => r.evalId === e.path),
        input.verbose,
        input.host,
      ),
    ),
  }))
  const tokens = formatUsage(record.cost.usage)
  const oracleSummary = record.oracle ? oracleTallyText(suite) : ''
  const done = [
    `Done in ${formatDuration(record.durationMs)}`,
    oracleSummary || tallyText(suite) || 'nothing ran',
    tokens,
    formatCost(runCost(record.cost)),
  ]
    .filter(Boolean)
    .join(' · ')
  const notes = [
    ...(input.notRun
      ? [
          `Incomplete: ${plural(input.notRun, 'trial')} this resume’s filters left out ${input.notRun === 1 ? 'is' : 'are'} not run; reeval run --resume ${record.runId} runs ${input.notRun === 1 ? 'it' : 'them'}`,
        ]
      : []),
    ...(record.status === 'budget' && !input.notRun
      ? ['Budget reached: trials that hadn’t started were skipped']
      : []),
    ...(record.status === 'interrupted' && !input.notRun
      ? ['Interrupted: trials that hadn’t finished were canceled']
      : []),
  ]
  return { files, errors: suite.errors, done, notes, hiddenRemarks: hidden }
}

/** The pointers under the closing line: the studio and the run's summary.md. */
export const pointerLine = (summaryPath: string, host?: string) =>
  `Browse it: reeval studio · summary ${onHost(summaryPath, host)}`

/** A path the run printed, marked with the run's host when it's another one's. */
export const onHost = (path: string, host?: string) => (host ? `${path} (on ${host})` : path)
