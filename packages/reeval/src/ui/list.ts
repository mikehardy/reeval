// The status list as text, for every surface that prints it line by line: CI and pipes (with
// tree glyphs), coding agents (without), and the interactive list's rows. `LiveList` builds the
// rows a run in progress shows from its events, before the record exists.
import { formatDuration, plural } from '../text.ts'
import type { Cell, ResolvedGate } from '../types.ts'
import { caseLabel } from '../view/family.ts'
import type { Colors } from './colors.ts'
import type { CollectedEval, EvalResult, Progress, TrialRef } from './events.ts'
import { failureReason, outcomeOf, phaseOf, trialAxes } from './format.ts'
import {
  columns,
  type DetailLine,
  type DetailMark,
  type StatusFile,
  type StatusIcon,
  type StatusList,
  type StatusRow,
  shownDetail,
} from './status.ts'

export const ICON: Record<StatusIcon, string> = {
  queued: '·',
  running: '◌',
  failing: '◌',
  pass: '✓',
  fail: '✗',
  observe: '·',
  skipped: '–',
  canceled: '○',
}

/** The spinner the interactive list draws a running eval with. */
export const SPINNER = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏']

export function paintIcon(c: Colors, icon: StatusIcon, glyph = ICON[icon]): string {
  if (icon === 'pass') return c.green(glyph)
  if (icon === 'fail' || icon === 'failing') return c.red(glyph)
  if (icon === 'running') return c.teal(glyph)
  if (icon === 'canceled') return c.yellow(glyph)
  return c.dim(glyph)
}

export const MARK: Record<DetailMark, string> = {
  spin: ICON.running,
  pass: ICON.pass,
  fail: ICON.fail,
  miss: ICON.fail,
  error: ICON.fail,
  queued: ICON.queued,
  skipped: ICON.skipped,
}

/** A detail line in parts, each with its paint: its mark (`glyph` for a spinning one), text and note. */
export type Segment = { text: string; paint: (text: string) => string }

export function detailSegments(c: Colors, line: DetailLine, glyph?: string): Segment[] {
  const mark = line.mark
  const markPaint =
    mark === 'pass'
      ? c.green
      : mark === 'fail' || mark === 'error'
        ? c.red
        : mark === 'spin'
          ? c.teal
          : c.dim
  const textPaint =
    line.tone === 'red'
      ? c.red
      : line.tone === 'dim'
        ? c.dim
        : line.tone === 'heading'
          ? c.bold
          : (t: string) => t
  return [
    ...(mark
      ? [{ text: `${mark === 'spin' && glyph ? glyph : MARK[mark]} `, paint: markPaint }]
      : []),
    { text: line.text, paint: textPaint },
    ...(line.note ? [{ text: ` · ${line.note}`, paint: c.dim }] : []),
  ]
}

export function paintDetail(c: Colors, line: DetailLine, glyph?: string): string {
  const parts = detailSegments(c, line, glyph).map((s) => (s.text ? s.paint(s.text) : ''))
  return `${'  '.repeat(line.depth)}${parts.join('')}`
}

const NAME_MAX = 60

/** The name column's width in a file: its longest name, at most `NAME_MAX`. */
export const nameWidth = (rows: StatusRow[]) =>
  Math.min(NAME_MAX, Math.max(0, ...rows.map((r) => r.name.length)))

const fit = (name: string, width: number) =>
  name.length > width ? `${name.slice(0, width - 1)}…` : name.padEnd(width)

/** The summary column's width in a file: its longest summary that a target follows. */
export const summaryWidth = (rows: StatusRow[]) =>
  Math.max(0, ...rows.filter((r) => r.target).map((r) => r.summary.length))

export const rowText = (c: Colors, row: StatusRow, width: number, glyph?: string, summary = 0) =>
  `${paintIcon(c, row.icon, glyph)} ${fit(row.name, width)}  ${
    row.target ? `${row.summary.padEnd(summary)}  ${c.dim(row.target)}` : c.dim(row.summary)
  }`.trimEnd()

export type ListTextOptions = {
  colors: Colors
  /** `├─`/`└─` before each row and `│` down a detail; off for coding agents. */
  glyphs: boolean
  /** Which rows print their detail. */
  expand: (row: StatusRow) => boolean
  /** The full detail (`-v`), not the compact one. */
  full?: boolean
  /** Case rows past the compact detail's eight stay out of a full detail without `-v`. */
  capped?: boolean
}

/** Each file's heading and rows, a blank line between files. */
export function fileLines(files: StatusFile[], o: ListTextOptions): string[] {
  const c = o.colors
  const out: string[] = []
  for (const [i, file] of files.entries()) {
    if (i) out.push('')
    out.push(c.bold(file.path))
    const width = nameWidth(file.rows)
    const summary = summaryWidth(file.rows)
    for (const [j, row] of file.rows.entries()) {
      const last = j === file.rows.length - 1
      const branch = o.glyphs ? c.dim(last ? '└─ ' : '├─ ') : '  '
      out.push(`${branch}${rowText(c, row, width, undefined, summary)}`)
      if (!o.expand(row)) continue
      const down = o.glyphs ? c.dim(last ? '     ' : '│    ') : '    '
      for (const line of shownDetail(row.detail, o.full ?? false, o.capped)) {
        out.push(`${down}${paintDetail(c, line)}`.trimEnd())
      }
    }
  }
  return out
}

/**
 * The whole list once, as the run ends: misses, compares and evals with remarks expanded (with `-v`, every
 * row), other passes on one line each. `full` adds the detail the interactive list keeps behind
 * `→ more` (the rest of each message, file excerpts, snapshots); `-v` implies it.
 */
export function listLines(
  list: StatusList,
  c: Colors,
  glyphs: boolean,
  pointer: string,
  verbose = false,
  full = verbose,
): string[] {
  const capped = full && !verbose
  const expand = (row: StatusRow) =>
    row.detail.length > 0 &&
    (verbose ||
      row.compare ||
      row.oracle ||
      row.answers ||
      row.remarks > 0 ||
      row.missed ||
      row.icon === 'fail' ||
      row.icon === 'canceled')
  return [
    ...list.errors.flatMap((e) => [c.red(`error: ${e.split('\n')[0] ?? ''}`)]),
    ...(list.errors.length ? [''] : []),
    ...fileLines(list.files, { colors: c, glyphs, expand, full, capped }),
    '',
    ...(list.hiddenRemarks ? [c.dim(`+${plural(list.hiddenRemarks, 'more remark')} (-v)`)] : []),
    ...list.notes.map((n) => c.yellow(n)),
    list.done,
    c.dim(pointer),
  ]
}

type LiveTrial = {
  key: string
  axes: string
  n: number
  state: 'queued' | 'running' | 'pass' | 'fail' | 'error' | 'skipped' | 'canceled'
  gated: boolean
  /** Its cell's key and gates, as planned; a cell's trials decide it together. */
  cell?: string
  gates?: ResolvedGate[]
  /** Its cell as planned, which heads its case table column as the finished table does. */
  place?: Cell
  phase: string
  error?: string
  /** Its case's key, on an eval with `cases`. */
  case?: string
}

/**
 * Whether some cell's ended trials already miss its gates, whatever its other trials do.
 * `min-lift` is decided only from the record.
 */
function gateMissed(trials: LiveTrial[]): boolean {
  // A trial not yet started has no cell yet; it may be any cell's, so each counts it as left.
  const unplaced = trials.filter((a) => !a.cell).length
  const cells = new Map<string, LiveTrial[]>()
  for (const a of trials) if (a.cell) cells.set(a.cell, [...(cells.get(a.cell) ?? []), a])
  return [...cells.values()].some((own) => {
    const passGates = (own[0]?.gates ?? []).filter((g) => g.kind !== 'min-lift')
    const failed = own.filter((a) => a.state === 'fail').length
    const errored = own.filter((a) => a.state === 'error').length
    if (passGates.length === 0) return failed + errored > 0
    const passed = own.filter((a) => a.state === 'pass').length
    const left = own.filter((a) => a.state === 'running').length + unplaced
    const best = passed + left + failed
    return passGates.some((gate) => {
      if (gate.kind === 'all-pass') return failed + errored > 0
      if (gate.kind === 'any-pass') return passed + left === 0 && failed + errored > 0
      return best > 0 ? (passed + left) / best < gate.rate : errored > 0
    })
  })
}

type LiveEval = { id: string; file: string; name: string; trials: LiveTrial[] }

const ended = (a: LiveTrial) => a.state !== 'queued' && a.state !== 'running'
const counted = (a: LiveTrial) => a.state !== 'skipped' && a.state !== 'canceled'

/** A case's trials in one cell: `2 of 2` once they've ended, else how far they've got. */
function liveCell(own: LiveTrial[]): string {
  if (!own.length) return '–'
  const passed = own.filter((a) => a.state === 'pass').length
  const total = own.filter(counted).length
  if (own.every(ended)) return total ? `${passed} of ${total}` : '–'
  if (!own.some(ended)) return own.some((a) => a.state === 'running') ? 'running' : 'queued'
  return `${passed} of ${own.length} so far`
}

/** A case's mark: spinning while a trial runs, then its outcome once every trial ended. */
function liveMark(own: LiveTrial[], failedEval: boolean): DetailMark {
  if (own.some((a) => a.state === 'running')) return 'spin'
  if (!own.every(ended)) return 'queued'
  if (!own.some(counted)) return 'skipped'
  const missed = own.some((a) => a.gated && (a.state === 'fail' || a.state === 'error'))
  return !missed ? 'pass' : failedEval ? 'fail' : 'miss'
}

/**
 * The case table while an eval with cases runs, shaped as the finished one: a row per case and a
 * column per cell, the baseline first, each filling in as its trials end.
 */
function caseLines(trials: LiveTrial[], failedEval: boolean): DetailLine[] {
  const places = new Map<string, Cell>()
  for (const a of trials) if (a.cell && a.place && !places.has(a.cell)) places.set(a.cell, a.place)
  const label = heading([...places.values()])
  const heads = new Map<string, string>()
  const baseline = (a: LiveTrial) => Number(a.place?.role === 'baseline')
  for (const a of [...trials].sort((x, y) => baseline(y) - baseline(x))) {
    if (a.cell && !heads.has(a.cell)) heads.set(a.cell, a.place ? label(a.place) : a.axes)
  }
  const cases = [...new Set(trials.flatMap((a) => (a.case === undefined ? [] : [a.case])))]
  const of = (name: string) => trials.filter((a) => a.case === name)
  const table = columns([
    ['case', ...heads.values()],
    ...cases.map((name) => [
      name,
      ...[...heads.keys()].map((cell) => liveCell(of(name).filter((a) => a.cell === cell))),
    ]),
  ])
  return [
    { depth: 0, text: `  ${table[0] ?? ''}`, tone: 'dim', cases: 'head' },
    ...cases.map((name, i): DetailLine => {
      const failures = of(name).filter((a) => a.state === 'fail' || a.state === 'error')
      const first = failures.find((a) => a.error)?.error
      const more = failures.length > 1 ? ` (+${failures.length - 1} more)` : ''
      return {
        depth: 0,
        text: table[i + 1] ?? '',
        mark: liveMark(of(name), failedEval),
        cases: 'row',
        ...(first ? { note: `${first}${more}` } : {}),
      }
    }),
  ]
}

/**
 * A cell's column heading, as the finished case table words it: on a compare the baseline's
 * environment or the variant, with the harness when there are several; else the harness, with the
 * environment and sandbox where the cells differ in them.
 */
function heading(cells: Cell[]): (c: Cell) => string {
  const several = (part: (c: Cell) => string) => new Set(cells.map(part)).size > 1
  const harnesses = several((c) => c.harness)
  const envs = several((c) => c.environment)
  const sandboxes = several((c) => c.sandbox)
  if (cells.some((c) => c.role === 'variant')) {
    return (c) =>
      [
        c.role === 'baseline' ? `${c.environment} (baseline)` : (c.variant ?? c.environment),
        harnesses ? c.harness : '',
      ]
        .filter(Boolean)
        .join(' · ')
  }
  return (c) =>
    [c.harness, envs ? `in ${c.environment}` : '', sandboxes ? `on ${c.sandbox}` : '']
      .filter(Boolean)
      .join(' ')
}

/** The list while a run goes, from its events: each eval's trials and where they are. */
export class LiveList {
  readonly #evals = new Map<string, LiveEval>()
  readonly #byKey = new Map<string, LiveTrial>()
  readonly #harness: string
  #planned = 0

  constructor(harness: string) {
    this.#harness = harness
  }

  /** The plan's eval count, so the total holds from the start while files are still collected. */
  planned(evals: number) {
    this.#planned = evals
  }

  collected(file: string, evals: CollectedEval[]) {
    for (const x of evals) {
      if (x.skipped) continue
      // A case's trials are its eval's: one row, each trial naming its case.
      const family = x.trial?.family
      const id = family?.id ?? x.id
      const e = this.#evals.get(id) ?? {
        id,
        file,
        name: [...x.group, family?.name ?? x.name].join(' › '),
        trials: [],
      }
      const planned = x.trial
      const a: LiveTrial = {
        key: x.key,
        axes: planned ? trialAxes(planned, this.#harness) : '',
        n: planned?.n ?? e.trials.length + 1,
        state: 'queued',
        gated: planned?.gated ?? true,
        phase: '',
        ...(planned
          ? {
              cell: planned.cell.key,
              gates: planned.gates,
              place: planned.cell,
            }
          : {}),
        ...(family ? { case: caseLabel(family.name, x.name) } : {}),
      }
      e.trials.push(a)
      this.#byKey.set(x.key, a)
      this.#evals.set(id, e)
    }
  }

  start(ref: TrialRef) {
    const a = this.#byKey.get(ref.key)
    if (!a) return
    a.state = 'running'
    a.n = ref.trial?.n ?? a.n
    a.axes = trialAxes(ref.trial, this.#harness)
    a.gated = ref.trial?.gated ?? true
    if (ref.trial) {
      a.cell = ref.trial.cell.key
      a.gates = ref.trial.gates
      a.place ??= ref.trial.cell
    }
    a.phase = phaseOf(undefined)
  }

  progress(key: string, progress: Progress) {
    const a = this.#byKey.get(key)
    if (a && progress.kind !== 'warning') a.phase = phaseOf(progress)
  }

  end(result: EvalResult) {
    const a = this.#byKey.get(result.key)
    if (!a) return
    const outcome = outcomeOf(result)
    a.gated = result.trial?.gated ?? true
    if (result.trial) {
      a.cell = result.trial.cell.key
      a.gates = result.trial.gates
      a.place ??= result.trial.cell
    }
    a.state =
      outcome === 'pass'
        ? 'pass'
        : outcome === 'skipped'
          ? 'skipped'
          : outcome === 'canceled'
            ? 'canceled'
            : outcome === 'fail'
              ? 'fail'
              : 'error'
    if (a.state === 'fail' || a.state === 'error') a.error = failureReason(result) || undefined
  }

  /**
   * Evals with every trial ended, and evals in all (the plan's, or as many as were collected
   * when that's more); of the ended ones, those that failed, and of the rest, those with a run
   * that already failed (`failing`), which isn't their outcome yet.
   */
  counts(): { done: number; total: number; running: number; failed: number; failing: number } {
    const rows = [...this.#evals.values()].map((e) => this.#row(e).icon)
    const all = [...this.#evals.values()]
    const finished = (e: LiveEval) =>
      e.trials.every((a) => a.state !== 'queued' && a.state !== 'running')
    return {
      done: all.filter(finished).length,
      total: Math.max(this.#planned, all.length),
      running: all.filter((e) => e.trials.some((a) => a.state === 'running')).length,
      failed: rows.filter((i) => i === 'fail').length,
      failing: rows.filter((i) => i === 'failing').length,
    }
  }

  files(): StatusFile[] {
    const by = new Map<string, StatusRow[]>()
    for (const e of this.#evals.values()) {
      const rows = by.get(e.file) ?? []
      rows.push(this.#row(e))
      by.set(e.file, rows)
    }
    // In path order, as the finished list has them, whichever file's worker collected first.
    return [...by]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([path, rows]) => ({ path, rows }))
  }

  #row(e: LiveEval): StatusRow {
    const ended = e.trials.filter((a) => a.state !== 'queued' && a.state !== 'running')
    const running = e.trials.some((a) => a.state === 'running')
    const decide = e.trials.some((a) => a.gated) ? e.trials.filter((a) => a.gated) : e.trials
    const failed = gateMissed(decide)
    const done = ended.length === e.trials.length
    // Only an eval whose every trial ended gets its ✓ or ✗; one still going with a failed trial
    // spins red, so the failure shows without reading as the outcome.
    const icon: StatusIcon = !done
      ? failed
        ? 'failing'
        : running || ended.length
          ? 'running'
          : 'queued'
      : failed
        ? 'fail'
        : decide.every((a) => !a.gated)
          ? 'observe'
          : 'pass'
    const passed = decide.filter((a) => a.state === 'pass').length
    const cases = new Set(e.trials.flatMap((a) => (a.case === undefined ? [] : [a.case]))).size
    const summary = [
      done
        ? `${passed} of ${plural(decide.length, 'trial')} passed`
        : `${ended.length} of ${plural(e.trials.length, 'trial')} done`,
      cases ? plural(cases, 'case') : '',
    ]
      .filter(Boolean)
      .join(' · ')
    // With cases, a failed trial's message is its case row's note.
    const detail = cases ? caseLines(e.trials, failed) : e.trials.map((a) => this.#trialLine(a))
    return { id: e.id, name: e.name, icon, summary, detail, remarks: 0, compare: false }
  }

  /** A trial as a detail line. A failed check is a fail, its message dim; only an error (a timeout, infra) is red. */
  #trialLine(a: LiveTrial): DetailLine {
    const who = `${a.axes || this.#harness}${a.case ? ` · ${a.case}` : ''} #${a.n}`
    if (a.state === 'running') return { depth: 0, mark: 'spin', text: `${who} ${a.phase}` }
    if (a.state === 'queued')
      return { depth: 0, mark: 'queued', text: `${who} queued`, tone: 'dim' }
    if (a.state === 'pass') return { depth: 0, mark: 'pass', text: `${who} passed` }
    if (a.state === 'skipped' || a.state === 'canceled') {
      return { depth: 0, mark: 'skipped', text: `${who} ${a.state}`, tone: 'dim' }
    }
    if (a.state === 'fail') {
      return {
        depth: 0,
        mark: a.gated ? 'fail' : 'miss',
        text: `${who} failed`,
        ...(a.error ? { note: a.error } : {}),
      }
    }
    const error = a.error ? `: ${a.error}` : ''
    return { depth: 0, mark: 'error', text: `${who} errored${error}`, tone: 'red' }
  }
}

/** `… 2 of 5 evals done (3m 05s)`, the line CI prints on a timer while a run goes. */
export const progressText = (done: number, total: number, elapsedMs: number) =>
  `… ${done} of ${plural(total, 'eval')} done (${formatDuration(elapsedMs)})`
