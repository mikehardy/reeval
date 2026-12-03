// An eval against its gates, as every surface words it: the CLI's result header, tally line,
// and the run report's headline share these pure formatters.

import { gateLabel } from '../gate.ts'
import { plural } from '../text.ts'
import type { Gate } from '../types.ts'
import { scorePercent as percent } from './report/format.ts'
import type { EvalResult, ScoredTrial, SuiteTally } from './suite.ts'

const counts = (a: ScoredTrial) => a.score !== null

/** Short helper name for a gate kind (`allPass`, `anyPass`, `passRate`, `minLift`). */
export function gateShortName(kind: Gate['kind']): string {
  switch (kind) {
    case 'all-pass':
      return 'allPass'
    case 'any-pass':
      return 'anyPass'
    case 'pass-rate':
      return 'passRate'
    case 'min-lift':
      return 'minLift'
  }
}

/** How the eval stands: `pass` and `fail` only when gated, `report` otherwise. */
export function standing(
  e: Pick<EvalResult, 'todo' | 'notRun' | 'outcome' | 'gated' | 'scored'>,
): 'pass' | 'fail' | 'report' | 'infra' | 'skipped' {
  if (e.todo || e.notRun || e.outcome === 'skipped' || e.outcome === 'canceled') return 'skipped'
  if (!e.scored.some(counts) && e.outcome === 'infra_error') return 'infra'
  if (!e.gated) return 'report'
  return e.outcome === 'pass' ? 'pass' : e.outcome === 'fail' ? 'fail' : 'infra'
}

/**
 * Header gate status line: `gate: allPass() failed · minLift(0.2) passed`, `report-only`,
 * or the eval's non-counted status (`todo`, `not run`, `skipped`, `canceled`, `infra error`).
 */
export function gateStatusLine(
  e: Pick<EvalResult, 'todo' | 'notRun' | 'outcome' | 'gated' | 'gates' | 'scored'>,
): string {
  if (e.todo) return 'todo'
  if (e.notRun) return 'not run'
  if (e.outcome === 'skipped') return 'skipped'
  if (e.outcome === 'canceled') return 'canceled'
  if (!e.scored.some(counts) && e.outcome === 'infra_error') return 'infra error'
  if (!e.gated || e.gates.length === 0) return 'report-only'
  const parts = e.gates.map((g) => {
    const word =
      g.outcome === 'pass'
        ? 'passed'
        : g.outcome === 'fail'
          ? 'failed'
          : g.outcome === 'skipped'
            ? 'skipped'
            : 'infra error'
    return `${gateLabel(g)} ${word}`
  })
  return `gate: ${parts.join(' · ')}`
}

/**
 * Concise pass/score summary for one-line displays and report headlines:
 * `100% (4/4)`, `mean 79% · 0/4 trials ≥ 80%`, or `skipped` / `infra error`.
 */
export function gateSummary(e: EvalResult): string {
  if (e.todo) return 'todo'
  if (e.notRun) return 'not run'
  const runs = e.scored.filter(counts)
  if (!runs.length) {
    return e.outcome === 'infra_error'
      ? 'infra error'
      : e.outcome === 'canceled'
        ? 'canceled'
        : 'skipped'
  }
  const infra = e.scored.filter((a) => a.outcome === 'infra_error').length
  const more = infra ? ` · ${plural(infra, 'infra error')}` : ''
  const hits = runs.filter((a) => a.outcome === 'pass').length
  if (e.minScore < 1) {
    const meanScore = e.meanScore ?? runs.reduce((s, a) => s + (a.score ?? 0), 0) / runs.length
    return `mean ${percent(meanScore, e.minScore)} · ${hits}/${plural(runs.length, 'trial')} ≥ ${percent(e.minScore)}${more}`
  }
  return `${percent(hits / runs.length)} (${hits}/${runs.length})${more}`
}

export type TallyPart = { text: string; tone?: 'red' | 'green' | 'yellow' | 'dim' }

/**
 * `1 eval · 0 passed · 1 failed gate (allPass)` or `3 evals · 1 passed · 1 failed gate (allPass) · 1 report-only`,
 * with run errors first and non-counted evals after.
 */
export function tallyParts(t: SuiteTally): TallyPart[] {
  const parts: TallyPart[] = []
  if (t.errors > 0) parts.push({ text: plural(t.errors, 'run error'), tone: 'red' })
  if (t.evals > 0) parts.push({ text: plural(t.evals, 'eval') })
  if (t.passed > 0 || t.failed > 0) {
    parts.push(
      t.passed > 0 ? { text: `${t.passed} passed`, tone: 'green' } : { text: `${t.passed} passed` },
    )
  }
  if (t.failed > 0) {
    const gates = t.failedGates.length
      ? ` ${t.failed === 1 ? 'gate' : 'gates'} (${t.failedGates.join(', ')})`
      : ''
    parts.push({ text: `${t.failed} failed${gates}`, tone: 'red' })
  }
  if (t.reportOnly > 0) parts.push({ text: `${t.reportOnly} report-only`, tone: 'dim' })
  if (t.infraError > 0) parts.push({ text: plural(t.infraError, 'infra error'), tone: 'yellow' })
  if (t.canceled > 0) parts.push({ text: `${t.canceled} canceled`, tone: 'yellow' })
  if (t.skipped > 0) parts.push({ text: `${t.skipped} skipped`, tone: 'dim' })
  return parts
}
