// Plain text helpers for terminal trial/eval rendering: source locations, status marks,
// expansion criteria, unrun cases, and thrown-task facts (`layout.ts` and `status.ts`).

import type { TrialFailure } from '../types.ts'
import type { EvalResult } from '../view/suite.ts'

/** `evals/a.eval.ts:12` from `source:evals/a.eval.ts#L12`. */
export const location = (at: string) => at.replace(/^source:/, '').replace(/#L(\d+)$/, ':$1')

/** `✓` and `✗` for a gated eval's pass and fail, `–` for skipped, else a neutral `·`. */
export const MARK = { pass: '✓', fail: '✗', report: '·', infra: '·', skipped: '–' } as const

/** Trials expand on a fail, infra/canceled outcome, a task that threw, or with `-v`. */
export const expands = (e: EvalResult, verbose: boolean) =>
  e.scored.length > 0 &&
  (verbose || (e.outcome !== 'pass' && e.outcome !== 'skipped') || e.scored.some((a) => a.failure))

/** The cases a stopped run never reached, as `#key`: they have no trial to score. */
export const notRunCases = (e: EvalResult): string[] =>
  (e.cases ?? []).filter((k) => k.notRun).map((k) => `#${k.label}`)

/**
 * A stack frame in the project's own files, whose paths the record made relative: not Node's, a
 * package's or reeval's.
 */
const ownFrame = (line: string) =>
  line.startsWith('at ') &&
  /:\d+:\d+\)?$/.test(line) &&
  !/node:|node_modules|file:|\(\/|^at \/|[A-Za-z]:\\/.test(line)

const STACK_FRAMES = 5

/**
 * What the task threw, under its reason: an `EvalError`'s meta as `key: value`, the turn it threw
 * after, and its stack's frames in the project.
 */
export function failureFacts(f: Pick<TrialFailure, 'meta' | 'turn' | 'stack'>): {
  meta: string[]
  turn: string
  frames: string[]
} {
  return {
    meta: Object.entries(f.meta ?? {}).map(([key, value]) => {
      const text = typeof value === 'string' ? value : JSON.stringify(value)
      return `${key}: ${text.replace(/\s+/g, ' ').trim()}`
    }),
    turn: f.turn ? `after turn ${f.turn}` : 'before the first turn',
    frames: (f.stack ?? '')
      .split('\n')
      .map((l) => l.trim())
      .filter(ownFrame)
      .slice(0, STACK_FRAMES),
  }
}
