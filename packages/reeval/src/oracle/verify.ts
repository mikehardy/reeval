import type { EvalRecord, GradeRecord } from '../types.ts'
import type { OracleCellMeta, OracleCheckRecord } from './types.ts'

const pct = (n: number) => `${Math.round(n * 100)}%`

/** Whether one grader caught a bug: it errored or scored below 1. */
const graderFailed = (g: GradeRecord): boolean =>
  g.error !== undefined || (g.score !== undefined && g.score !== null && g.score < 1)

/**
 * Verifies an oracle trial after grading has finished (or after a trial with no graders finished).
 *
 * - Reference (`expect: 'pass'`): passes when the trial meets `threshold`, and collects warnings
 *   for any judge grader that scored below 1 on a passing reference.
 * - Canary (`expect: { fail }`): passes when the trial misses `threshold` AND every grader named
 *   in `expect.fail` failed (< 1 or errored). Otherwise fails with an actionable explanation.
 */
export function verifyOracle(
  oracle: OracleCellMeta,
  record: Pick<EvalRecord, 'outcome' | 'score' | 'grades' | 'error'>,
  threshold = 1,
): { outcome: 'pass' | 'fail'; check: OracleCheckRecord; error?: Error } {
  const grades = record.grades ?? []
  const score = record.score ?? (record.outcome === 'pass' ? 1 : 0)

  if (oracle.expect === 'pass') {
    const passed = record.outcome === 'pass' && score >= threshold
    const warnings = passed
      ? grades
          .filter(
            (g) => g.kind === 'judge' && g.score !== undefined && g.score !== null && g.score < 1,
          )
          .map(
            (g) =>
              `judge grader "${g.grader}" scored ${pct(g.score as number)} (< 100%) on reference oracle "${oracle.name}"`,
          )
      : []
    const check: OracleCheckRecord = {
      expect: 'pass',
      passed,
      ...(warnings.length ? { warnings } : {}),
    }
    if (passed) return { outcome: 'pass', check }
    return {
      outcome: 'fail',
      check,
      error: new Error(
        record.error?.message ??
          `reference oracle "${oracle.name}" scored ${pct(score)} (needed ${pct(threshold)})`,
      ),
    }
  }

  // Canary: expect: { fail: [...] }
  const wanted = oracle.expect.fail
  const byName = new Map(grades.map((g) => [g.grader, g]))
  const caughtBy: string[] = []
  const missedBy: string[] = []
  for (const name of wanted) {
    const g = byName.get(name)
    if (g && graderFailed(g)) caughtBy.push(name)
    else missedBy.push(name)
  }

  // The trial must miss the eval's threshold, AND every named grader must have failed.
  const trialFailed = score < threshold
  if (trialFailed && missedBy.length === 0) {
    return {
      outcome: 'pass',
      check: {
        expect: oracle.expect,
        passed: true,
        caughtBy,
      },
    }
  }

  let message: string
  if (!trialFailed) {
    message = `canary oracle "${oracle.name}" passed (score ${pct(score)} ≥ ${pct(threshold)}); expected ${wanted.join(', ')} to catch it`
  } else {
    message = `canary oracle "${oracle.name}" failed overall (score ${pct(score)}), but ${missedBy.join(', ')} passed; expected ${missedBy.join(', ')} to catch it`
  }
  return {
    outcome: 'fail',
    check: {
      expect: oracle.expect,
      passed: false,
      ...(caughtBy.length ? { caughtBy } : {}),
      ...(missedBy.length ? { missedBy } : {}),
    },
    error: new Error(message),
  }
}
