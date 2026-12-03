// An eval against its gates, as every surface words it: the CLI's result line and the run
// report's headline say the same thing.

import { plural } from '../text.ts'
import { scorePercent as percent } from './report/format.ts'
import type { EvalResult, ScoredTrial } from './suite.ts'

const counts = (a: ScoredTrial) => a.score !== null

/**
 * The mean score, then what the eval is judged on against its `minScore` and gates.
 */
export function targetNumber(e: EvalResult): string {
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
  const meanScore = e.meanScore ?? runs.reduce((s, a) => s + (a.score ?? 0), 0) / runs.length
  return `mean ${percent(meanScore, e.minScore)} · ${judgedOn(e, runs)}${more}`
}

function judgedOn(e: EvalResult, trials: ScoredTrial[]): string {
  const hits = trials.filter((a) => a.outcome === 'pass').length
  const at = e.minScore === 1 ? 'at 100%' : `≥ ${percent(e.minScore)}`
  const of = `${hits}/${plural(trials.length, 'trial')} ${at}`
  const bestOf = (e.cells ?? e.cases?.flatMap((k) => k.cells) ?? []).find((c) => c.bestOf)?.bestOf
  if (bestOf) return `${of} (best of ${bestOf})`
  const anyOnly = e.gates.length === 1 && e.gates[0]?.kind === 'any-pass'
  if (anyOnly && trials.some((a) => a.case !== null)) {
    const cases = new Map<string, ScoredTrial[]>()
    for (const a of trials) {
      const key = `${a.case}\0${a.cell}`
      cases.set(key, [...(cases.get(key) ?? []), a])
    }
    const groups = [...cases.values()]
    const hit = groups.filter((g) => g.some((a) => a.outcome === 'pass')).length
    const k = Math.max(...groups.map((g) => g.length))
    const bar = e.minScore === 1 ? '100%' : `≥ ${percent(e.minScore)}`
    return `${hit}/${plural(groups.length, 'case')} hit ${bar} (pass@${k})`
  }
  if (anyOnly) return `${of} (pass@${trials.length})`
  const worst = Math.min(...trials.map((a) => a.score ?? 0))
  const head = hits === trials.length && e.minScore < 1 ? `every trial ${at}` : of
  return `${head}${worst < 1 && trials.length > 1 ? `, worst ${percent(worst, e.minScore)}` : ''}`
}

/** How the eval stands: `pass` and `fail` only when gated, `report` otherwise. */
export function standing(e: EvalResult): 'pass' | 'fail' | 'report' | 'infra' | 'skipped' {
  if (e.todo || e.notRun || e.outcome === 'skipped' || e.outcome === 'canceled') return 'skipped'
  if (!e.scored.some(counts) && e.outcome === 'infra_error') return 'infra'
  if (!e.blocking) return 'report'
  return e.outcome === 'pass' ? 'pass' : e.outcome === 'fail' ? 'fail' : 'infra'
}
