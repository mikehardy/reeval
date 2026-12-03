// What a result means: gate policies, lift with its interval, and what a
// fingerprint covers. Pure functions here; the CLI behavior is in options.test.ts and
// history-compare.test.ts.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import {
  acrossOf,
  checksHeld,
  headToHeadLines,
  type PairTrial,
  pairsOf,
  pairTallies,
  ratesOf,
  sampleReasons,
  splitsLabel,
  VOTE_REASON_CAP,
  voteOf,
} from '../src/compare/pairs.ts'
import {
  answerable,
  answerQuestion,
  blindInput,
  blindPair,
  questionRequest,
  stagedTrial,
} from '../src/compare/questions.ts'
import { resolveQuestionState } from '../src/compare/state.ts'
import { reclassifyTimeout, recordFailure } from '../src/trial/record.ts'
import type { Trial } from '../src/trial/state.ts'

const TASK_AND_DIFF = resolveQuestionState({ task: true, diff: true })

import type { EngineEval } from '../src/engine/node.ts'
import { defineEnvironment } from '../src/environment.ts'
import { TimeoutError } from '../src/errors.ts'
import {
  bodyHash,
  canonicalJson,
  caseHash,
  caseJson,
  optionsHash,
  sourcesPart,
} from '../src/eval-source.ts'
import { allPass, anyPass, minLift, passRate, resolveEvalGates } from '../src/gate.ts'
import { fingerprintOf, judgmentKey, rerollRecord } from '../src/history/assemble.ts'
import { familiesOf } from '../src/history/families.ts'
import { mergeOutcome } from '../src/history/outcome.ts'
import { runnerInfo } from '../src/history/provenance.ts'
import type { EvalEntry, FamilyLift, FingerprintParts } from '../src/history/types.ts'
import { sha256 } from '../src/ids.ts'
import { patchForJudge } from '../src/judge/patch.ts'
import {
  containsZero,
  familySmallSample,
  liftInterval,
  mcnemar,
  meanInterval,
  PAIRED_MIN,
  pairedLiftInterval,
  runsToSettle,
  signedRank,
  smallSample,
  t975,
  wilson,
} from '../src/stats.ts'
import type { BlindPair, EvalRecord, FakeExplainModel, FakeVote, Outcome } from '../src/types.ts'
import { EFFORT_MIN_TRIALS, effortVerdict } from '../src/view/effort.ts'
import { cellMetrics, cellOutcome, evaluateGates, scoresOf } from '../src/view/gate.ts'

const near = (actual: number, expected: number, what: string) =>
  assert.ok(Math.abs(actual - expected) < 5e-4, `${what}: ${actual} is not ${expected}`)

/** One family case: variant passes, variant counted, baseline passes, baseline counted. */
type FamilyCase = [number, number, number, number]

/** The pooled lift of variant cell `v` over baseline `c` across `cases`. */
function familyLift(cases: FamilyCase[]): FamilyLift {
  const trials = (cell: string, pass: number, counted: number) =>
    Array.from({ length: counted }, (_, i) => ({
      cell,
      outcome: i < pass ? 'pass' : 'fail',
      activity: { tools: 1, fileEdits: 0 },
      timings: { agentMs: 1000 },
      finalState: { changedFiles: [], files: {} },
    }))
  const evals = cases.map(
    ([vPass, vCounted, cPass, cCounted], i) =>
      ({
        file: 'family.eval.ts',
        family: { id: 'family', name: 'family', case: i, cases: cases.length },
        gates: [],
        cells: [
          {
            key: 'v',
            role: 'variant',
            agent: { id: 'cursor', kind: 'cursor', model: 'm' },
            sandbox: 'docker',
          },
          {
            key: 'c',
            role: 'baseline',
            agent: { id: 'cursor', kind: 'cursor', model: 'm' },
            sandbox: 'docker',
          },
        ],
        trials: [...trials('v', vPass, vCounted), ...trials('c', cPass, cCounted)],
      }) as unknown as EvalEntry,
  )
  const [family] = familiesOf(evals, () => undefined)
  const lift = family?.lifts[0]
  assert.ok(lift, 'the family has a lift')
  return lift
}

describe('Wilson interval for one pass rate', () => {
  // Reference values: Wilson score interval, 95%, as in Newcombe (1998) table I.
  const cases: Array<[number, number, number, number]> = [
    [0, 10, 0, 0.2775],
    [10, 10, 0.7225, 1],
    [5, 10, 0.2366, 0.7634],
    [8, 10, 0.4902, 0.9433],
    [1, 29, 0.0061, 0.1713],
  ]
  for (const [pass, n, low, high] of cases) {
    test(`${pass}/${n} is [${low}, ${high}]`, () => {
      const i = wilson(pass, n)
      near(i.low, low, 'low')
      near(i.high, high, 'high')
    })
  }

  test('no trials says nothing: [0, 1]', () => {
    assert.deepEqual(wilson(0, 0), { low: 0, high: 1 })
  })
})

describe("Newcombe's interval for lift, from two Wilson intervals", () => {
  test("Newcombe's worked example: 56/70 vs 48/80 is 0.2 in [0.0524, 0.3339]", () => {
    const d = liftInterval({ pass: 56, n: 70 }, { pass: 48, n: 80 })
    near(d.points, 0.2, 'points')
    near(d.low, 0.0524, 'low')
    near(d.high, 0.3339, 'high')
  })

  test('n/n against 0/n, both ways: the interval mirrors, and stays inside [-1, 1]', () => {
    const up = liftInterval({ pass: 5, n: 5 }, { pass: 0, n: 5 })
    const down = liftInterval({ pass: 0, n: 5 }, { pass: 5, n: 5 })
    assert.equal(up.points, 1)
    assert.equal(up.high, 1)
    near(up.low, 1 - Math.SQRT2 * (1 - wilson(5, 5).low), 'low')
    assert.equal(down.points, -1)
    near(down.low, -up.high, 'mirrored low')
    near(down.high, -up.low, 'mirrored high')
  })

  test('equal rates are centered on 0, and a single run each is too few to tell', () => {
    const same = liftInterval({ pass: 3, n: 5 }, { pass: 3, n: 5 })
    assert.equal(same.points, 0)
    near(same.low, -same.high, 'symmetric')
    const one = liftInterval({ pass: 1, n: 1 }, { pass: 0, n: 1 })
    assert.ok(one.low < 0 && one.high > 0, `1/1 vs 0/1 spans 0: [${one.low}, ${one.high}]`)
  })

  test('twin: a single Wilson interval on the difference would be wrong', () => {
    // Treating 56/70 − 48/80 as one proportion gives a different (and meaningless) interval.
    const wrong = wilson(Math.round(0.2 * 70), 70)
    assert.ok(Math.abs(wrong.low - 0.0524) > 0.01, 'the check tells the two methods apart')
  })
})

describe("paired lift over a pooled family's cases", () => {
  // Reference values: Newcombe (1998), "… based on paired data", table III, method 10.
  const cases: Array<[number, number, number, number, number, number]> = [
    [36, 12, 2, 0, 0.0569, 0.3404],
    [20, 12, 2, 16, 0.0562, 0.3292],
    [18, 12, 2, 18, 0.0562, 0.329],
    [30, 0, 0, 24, -0.0358, 0.0358],
  ]
  for (const [both, variantOnly, baselineOnly, neither, low, high] of cases) {
    test(`Newcombe method 10: ${both}, ${variantOnly}, ${baselineOnly}, ${neither} is [${low}, ${high}]`, () => {
      const i = pairedLiftInterval({ both, variantOnly, baselineOnly, neither })
      near(
        i.points,
        (variantOnly - baselineOnly) / (both + variantOnly + baselineOnly + neither),
        'points',
      )
      near(i.low, low, 'low')
      near(i.high, high, 'high')
    })
  }

  test('the paired interval is narrower than the independent one on the same rates', () => {
    const paired = pairedLiftInterval({ both: 20, variantOnly: 12, baselineOnly: 2, neither: 16 })
    const independent = liftInterval({ pass: 32, n: 50 }, { pass: 22, n: 50 })
    assert.ok(paired.high - paired.low < independent.high - independent.low)
  })

  test("McNemar's exact p is the sign test on the discordant pairs", () => {
    near(mcnemar(12, 2), 0.0129, 'StatsDirect: 12 vs 2')
    const six = mcnemar(6, 0)
    assert.ok(Math.abs(six - 2 * 0.5 ** PAIRED_MIN) < 1e-12, 'six discordant pairs reach p < 0.05')
    assert.ok(mcnemar(5, 0) > 0.05)
    assert.ok(Math.abs(mcnemar(5, 0) - 0.0625) < 1e-12)
    assert.ok(Math.abs(mcnemar(10, 2) - 0.0386) < 1e-4)
    assert.equal(mcnemar(0, 0), 1)
  })

  test("McNemar's p stays finite from 1,024 discordant pairs", () => {
    const even = mcnemar(512, 512)
    assert.ok(Math.abs(even - 1) < 1e-6, `512 vs 512: ${even}`)
    const close = mcnemar(1500, 1400)
    assert.ok(Math.abs(close - 0.066) < 1e-3, `SciPy: 1500 vs 1400 is 0.066, not ${close}`)
    assert.ok(Number.isFinite(mcnemar(600, 500)))
    const lopsided = mcnemar(1100, 5)
    assert.ok(lopsided > 0 && lopsided < 1e-300, `1100 vs 5: ${lopsided}`)
  })

  test('an interval that touches 0 contains it', () => {
    assert.equal(containsZero(-0.5, 0.5), true)
    assert.equal(containsZero(-0.883, 0), true)
    assert.equal(containsZero(0, 0.2), true)
    assert.equal(containsZero(0, 0), true)
    assert.equal(containsZero(0.001, 0.2), false)
    assert.equal(containsZero(-0.2, -0.001), false)
  })

  test('a family interval rounded to end at 0 is within noise', () => {
    // Eight cases at one trial a side: the variant wins one, the baseline six, one both fail.
    const family = familyLift([
      [1, 1, 0, 1],
      ...Array.from({ length: 6 }, (): FamilyCase => [0, 1, 1, 1]),
      [0, 1, 0, 1],
    ])
    assert.ok(family.interval.hi === 0, `rounds to end at 0: ${family.interval.hi}`)
    assert.equal(family.verdict, 'noise')
    assert.equal(family.withinNoise, true)
  })

  test('equal family differences tie in the signed-rank p, whichever counts made them', () => {
    // −1/3 and +1/3 share the smallest rank; as 0/3 − 1/3 and 3/3 − 2/3 they'd differ by an ulp.
    const thirds = familyLift([
      [0, 3, 0, 3],
      [0, 3, 0, 3],
      [0, 3, 0, 3],
      [0, 3, 1, 3],
      [2, 3, 0, 3],
      [3, 3, 2, 3],
    ])
    assert.equal(thirds.p, 0.75)
    const mixed = familyLift([
      [1, 2, 1, 3],
      [2, 3, 1, 2],
      [0, 2, 1, 3],
      [3, 3, 2, 3],
      [1, 3, 1, 3],
      [2, 2, 1, 2],
    ])
    assert.equal(mixed.p, 0.375, 'unequal counted: the sixths tie, and so do the thirds')
    const same = familyLift(Array.from({ length: 6 }, (): FamilyCase => [1, 3, 1, 3]))
    assert.equal(same.p, null, 'every difference zero')
  })

  test('the t interval over per-case differences', () => {
    const i = meanInterval([1, 0, 1, 1, 0.5])
    near(i.mean, 0.7, 'mean')
    near(i.low, 0.7 - 2.776 * 0.2, 'low')
    near(i.high, 0.7 + 2.776 * 0.2, 'high')
    assert.equal(meanInterval([1]).low, Number.NEGATIVE_INFINITY, 'one case bounds nothing')
    assert.equal(t975(30), 2.042)
    near(t975(1000), 1.962, 'Cornish–Fisher above the table')
  })

  test('the signed-rank p: exact, with mid-ranks, and normal above 20', () => {
    assert.deepEqual(signedRank([1, 2, 3, 4, 5, 6]), { p: 2 / 64, sign: 1 })
    assert.deepEqual(signedRank([-1, -2, -3, -4, -5, -6]), { p: 2 / 64, sign: -1 }, 'two-sided')
    assert.equal(signedRank([0, 0]), null, 'every difference zero')
    assert.deepEqual(signedRank([1, -1]), { p: 1, sign: 0 })
    const many = signedRank(Array.from({ length: 25 }, (_, i) => i + 1))
    assert.ok(many && many.p < 0.001 && many.sign === 1, `25 positive differences: ${many?.p}`)
  })

  test("a family's effort direction is the signed-rank test's, even when most cases tie", () => {
    // Thirteen cases: seven use the same tool calls on both sides, six use one fewer on the
    // variant. The median difference is 0; the six non-zero differences all say fewer.
    const evals = Array.from({ length: 13 }, (_, i) => {
      const trial = (cell: string, tools: number) => ({
        cell,
        outcome: 'pass',
        activity: { tools, fileEdits: 0 },
        timings: { agentMs: 1000 },
        finalState: { changedFiles: [], files: {} },
      })
      return {
        file: 'family.eval.ts',
        family: { id: 'family', name: 'family', case: i, cases: 13 },
        gates: [],
        cells: [
          {
            key: 'v',
            role: 'variant',
            agent: { id: 'cursor', kind: 'cursor', model: 'm' },
            sandbox: 'docker',
          },
          {
            key: 'c',
            role: 'baseline',
            agent: { id: 'cursor', kind: 'cursor', model: 'm' },
            sandbox: 'docker',
          },
        ],
        trials: [trial('v', i < 6 ? 2 : 3), trial('c', 3)],
      } as unknown as EvalEntry
    })
    const tools = familiesOf(evals, () => undefined)[0]?.lifts[0]?.effort.tools
    assert.equal(tools?.p, 0.031)
    assert.equal(tools?.verdict, 'fewer')
  })
})

describe('a small sample, and the runs that settle one', () => {
  const side = (pass: number, n: number) => ({ pass, n })
  test('below 4 counted a side, or an interval past 20 points that still holds 0', () => {
    assert.equal(smallSample(side(3, 3), side(0, 3)), true, 'fewer than 4 a side')
    assert.equal(
      smallSample(side(4, 4), side(0, 4)),
      false,
      'exactly 4, and the interval excludes 0',
    )
    assert.equal(smallSample(side(0, 4), side(0, 4)), true, 'a tie at 4 reaches 49 points')
    assert.equal(smallSample(side(8, 16), side(8, 16)), true)
    assert.equal(smallSample(side(16, 16), side(16, 16)), false)
    assert.equal(smallSample(side(25, 50), side(25, 50)), false)
    assert.equal(smallSample(side(12, 12), side(11, 12)), true, 'a near tie still reaches past 20')
  })
  test("a family's is its cases: fewer than PAIRED_MIN, or a wide interval", () => {
    assert.equal(familySmallSample(PAIRED_MIN - 1, -0.05, 0.05), true)
    assert.equal(familySmallSample(40, -0.088, 0.088), false, 'agreeing cases settle it')
    assert.equal(familySmallSample(12, -0.25, 0.25), true)
    assert.equal(familySmallSample(12, 0.3, 0.9), false, 'a wide interval that excludes 0')
  })
  test('runsToSettle finds the first n a side where the same rates stop being small', () => {
    assert.equal(runsToSettle(0, 0, 4), 16)
    assert.equal(runsToSettle(1, 1, 4), 16)
    const half = runsToSettle(0.5, 0.5, 4)
    assert.ok(half > 40 && half < 50, `50% settles in the 40s, got ${half}`)
    assert.equal(runsToSettle(0, 0, 30), 30, 'never below from')
  })
})

describe('the effort verdict', () => {
  test('its direction is the rank test’s, even when the medians are equal', () => {
    const variant = [0, 0, 0, 0, 1, 1, 1, 1, 1, 1]
    const baseline = [1, 1, 1, 1, 1, 1, 100, 100, 100, 100]
    const fewer = effortVerdict(variant, baseline)
    assert.equal(fewer.verdict, 'fewer')
    assert.ok((fewer.p ?? 1) < 0.05, `p ${fewer.p}`)
    assert.equal(effortVerdict(baseline, variant).verdict, 'more')
    assert.equal(effortVerdict([1, 1, 1, 2, 2], [1, 1, 2, 2, 2]).verdict, 'noise')
  })

  test('whether it can be tested depends on the ties, not only the counts', () => {
    const win = effortVerdict([1, 2, 3], [4, 4, 4, 4])
    assert.equal(win.verdict, 'fewer', 'one extreme ordering, not two: 1/35')
    assert.ok(Math.abs((win.p ?? 1) - 1 / 35) < 1e-9)
    assert.equal(effortVerdict([2, 2, 2, 3], [2, 2, 3, 3]).verdict, 'insufficient', 'floor 10/70')
    assert.equal(effortVerdict([2, 2, 2, 2], [2, 2, 2, 2]).verdict, 'insufficient')
    const flat = effortVerdict(Array(20).fill(5), Array(20).fill(5))
    assert.equal(flat.verdict, 'insufficient', 'the normal approximation, all tied')
    assert.ok(!Number.isNaN(flat.p))
    const ties = effortVerdict([...Array(19).fill(5), 6], Array(20).fill(5))
    assert.equal(ties.verdict, 'insufficient', 'the normal approximation, nearly all tied')
    assert.equal(effortVerdict([1, 2, 3], [4, 5, 6]).verdict, 'insufficient', 'untied 3 vs 3')
    const four = effortVerdict([1, 2, 3, 4], [5, 6, 7, 8])
    assert.equal(four.verdict, 'fewer')
    assert.ok(Math.abs((four.p ?? 1) - 2 / 70) < 1e-9, 'untied 4 vs 4 is 2/70')
    assert.equal(EFFORT_MIN_TRIALS, 4)
  })
})

describe('mergeOutcome and abort classification', () => {
  const failed = (errorName?: string, message = 'Eval timed out after 1s'): EngineEval =>
    ({ state: 'failed', errors: [message], errorName }) as EngineEval

  test('without a record, TimeoutError is a timeout and a "timed out" message is not', () => {
    assert.equal(mergeOutcome(failed('TimeoutError'), null).error?.kind, 'timeout')
    assert.equal(
      mergeOutcome(failed(undefined, 'setup step 1/1 "sleep" timed out after 1s'), null).error
        ?.kind,
      'assertion',
    )
  })

  test('a skipped trial keeps a staged pass, so a resume does not turn it into skipped', () => {
    const record = {
      outcome: 'pass',
      error: null,
    } as EvalRecord
    assert.deepEqual(mergeOutcome({ state: 'skipped', errors: [] } as EngineEval, record), {
      outcome: 'pass',
      error: null,
    })
    assert.deepEqual(mergeOutcome({ state: 'skipped', errors: [] } as EngineEval, null), {
      outcome: 'skipped',
      error: null,
    })
  })

  test("the worker's record wins, including an infra error whose message says timed out", () => {
    const record = {
      outcome: 'infra_error',
      error: { kind: 'infra', message: 'setup step timed out after 1s' },
    } as EvalRecord
    assert.deepEqual(mergeOutcome(failed('TimeoutError'), record), {
      outcome: 'infra_error',
      error: record.error,
    })
  })

  test('a passed engine state keeps a reclassified infra_error from the worker record', () => {
    const record = {
      outcome: 'infra_error',
      error: {
        kind: 'infra',
        message: 'Turn 0 ended with an error: The API rejected GEMINI_API_KEY',
        turn: { index: 0, kind: 'config' },
      },
    } as EvalRecord
    assert.deepEqual(mergeOutcome({ state: 'passed', errors: [] } as EngineEval, record), {
      outcome: 'infra_error',
      error: record.error,
    })
    assert.deepEqual(mergeOutcome({ state: 'passed', errors: [] } as EngineEval, null), {
      outcome: 'pass',
      error: null,
    })
  })

  test('recordFailure classifies an abort by TimeoutError, not the message', () => {
    const trial = (signal: AbortSignal) =>
      ({
        record: { error: null, judgements: [], outcome: 'pass' },
        signal,
        judgeThrown: new Set(),
      }) as unknown as Trial

    const timeout = new AbortController()
    timeout.abort(new TimeoutError('Eval timed out after 1s'))
    const timedOut = trial(timeout.signal)
    recordFailure(timedOut, new Error('ignored'), false, [])
    assert.deepEqual(timedOut.record.error, { kind: 'timeout', message: 'The eval timed out' })

    const cancel = new AbortController()
    cancel.abort(Object.assign(new Error('The run was canceled'), { name: 'AbortError' }))
    const canceled = trial(cancel.signal)
    recordFailure(canceled, new Error('ignored'), false, [])
    assert.deepEqual(canceled.record.error, {
      kind: 'aborted',
      message: 'The run was canceled',
    })

    const setup = new AbortController()
    setup.abort(new Error('setup step 1/1 "sleep" timed out after 1s'))
    const other = trial(setup.signal)
    recordFailure(other, new Error('setup timed out'), false, [])
    assert.deepEqual(other.record.error, { kind: 'aborted', message: 'The run was canceled' })
  })

  test("a timeout while the provider failed every model call of the turn is the provider's", () => {
    const timeout = { kind: 'timeout', message: 'The eval timed out' }
    const trial = (statuses: (number | null)[], before = 1) =>
      ({
        record: { error: { ...timeout }, judgements: [], outcome: 'fail' },
        turnCalls: { turn: 1, before },
        sandbox: { modelCalls: () => statuses.map((status) => ({ status })) },
      }) as unknown as Trial
    const outage = trial([200, 429, 503, null, 429])
    reclassifyTimeout(outage)
    assert.equal(outage.record.outcome, 'infra_error')
    assert.deepEqual(outage.record.error, {
      kind: 'infra',
      message:
        'The eval timed out while the model provider failed every model call in turn 1 (HTTP 429 ×2, HTTP 503)',
      turn: { index: 1, kind: 'transport' },
      provider: { cause: 'rate_limit', status: 429 },
    })
    const fivexx = trial([200, 500])
    reclassifyTimeout(fivexx)
    assert.equal(fivexx.record.error?.kind, 'infra')
    assert.equal(fivexx.record.error?.provider, undefined, 'a 500 names no stop')
    for (const [statuses, why] of [
      [[200, 500, 200], 'a stream the timeout cut counts as answered'],
      [[200, null], 'no call answered: one long streamed call'],
      [[200, 500, 400], 'a bad request is not an outage'],
      [[200, 401, 401], 'nor is a refused key'],
      [[500], 'the failed call was an earlier turn'],
    ] as const) {
      const a = trial([...statuses])
      reclassifyTimeout(a)
      assert.deepEqual(a.record.error, timeout, why)
      assert.equal(a.record.outcome, 'fail', why)
    }
    const between = { ...trial([500, 500], 0), turnCalls: undefined } as unknown as Trial
    reclassifyTimeout(between)
    assert.deepEqual(between.record.error, timeout, 'no turn cut off')
    const failed = trial([200, 500])
    failed.record.error = { kind: 'assertion', message: 'expected' }
    reclassifyTimeout(failed)
    assert.equal(failed.record.error.kind, 'assertion', 'only a timeout')
  })
})

describe('gates', () => {
  const runs = (spec: string): Outcome[] =>
    [...spec].map((c) => ({ p: 'pass', f: 'fail', i: 'infra_error', s: 'skipped' })[c] as Outcome)
  const cases: Array<[string, Parameters<typeof cellOutcome>[1], Outcome]> = [
    ['ppppf', [allPass()], 'fail'],
    ['ppppp', [allPass()], 'pass'],
    ['ppppi', [allPass()], 'pass'],
    ['pppfi', [allPass()], 'fail'],
    ['iiiii', [allPass()], 'infra_error'],
    ['issss', [allPass()], 'infra_error'],
    ['ppppf', [passRate(0.8)], 'pass'],
    ['pppff', [passRate(0.8)], 'fail'],
    ['ppppf', [passRate(0.9)], 'fail'],
    ['ppppi', [passRate(1)], 'pass'],
    ['iiiii', [passRate(0.5)], 'infra_error'],
    ['sssss', [passRate(0.5)], 'skipped'],
    ['ppppf', [], 'fail'],
    ['ppppi', [], 'infra_error'],
    ['ffffp', [anyPass()], 'pass'],
    ['fffff', [anyPass()], 'fail'],
    ['ffffi', [anyPass()], 'fail'],
    ['iiiii', [anyPass()], 'infra_error'],
  ]
  for (const [spec, gates, outcome] of cases) {
    test(`${spec} under ${JSON.stringify(gates)} is ${outcome}`, () => {
      assert.equal(cellOutcome(runs(spec), gates), outcome)
    })
  }

  test('allPass() matches passRate(1): infra only when nothing counted', () => {
    assert.equal(cellOutcome(runs('ppppi'), [allPass()]), cellOutcome(runs('ppppi'), [passRate(1)]))
    assert.equal(cellOutcome(runs('iiiii'), [allPass()]), cellOutcome(runs('iiiii'), [passRate(1)]))
    assert.equal(cellOutcome(runs('ppppi'), [allPass()]), 'pass')
    assert.equal(cellOutcome(runs('iiiii'), [allPass()]), 'infra_error')
  })

  test("more runs don't make a steady 80% agent fail a rate gate", () => {
    for (const n of [5, 10, 20]) {
      const outcomes = runs('p'.repeat(n * 0.8) + 'f'.repeat(n * 0.2))
      assert.equal(cellOutcome(outcomes, [passRate(0.8)]), 'pass', `${n} runs`)
      assert.equal(cellOutcome(outcomes, [allPass()]), 'fail', `${n} runs under allPass()`)
    }
  })

  test('passRate(r) gates on pass / counted, never meanScore', () => {
    // 0/4 passing with partial scores of 0.79 (minScore: 0.8) has meanScore 0.79 >= 0.75,
    // but passRate is 0/4 = 0 < 0.75, so passRate(0.75) must fail.
    const zeroPassCell = {
      role: 'single' as const,
      pass: 0,
      fail: 4,
      passRate: 0,
      scores: { meanScore: 0.79, passAtK: 0, passHatK: 0 },
      outcome: 'fail' as const,
    }
    const evalZero = evaluateGates(
      [{ kind: 'pass-rate', rate: 0.75, source: 'eval' }],
      [zeroPassCell],
    )
    assert.equal(evalZero.outcome, 'fail')
    assert.equal(evalZero.results[0]?.outcome, 'fail')
    assert.equal(evalZero.results[0]?.actual, 0)

    // 4/5 passing (passRate 0.8) passes passRate(0.8) even if meanScore is lower (e.g. minScore: 0.5).
    const fourOfFive = {
      role: 'single' as const,
      pass: 4,
      fail: 1,
      passRate: 0.8,
      scores: { meanScore: 0.6, passAtK: 1, passHatK: 0 },
      outcome: 'pass' as const,
    }
    const evalPass = evaluateGates([{ kind: 'pass-rate', rate: 0.8, source: 'eval' }], [fourOfFive])
    assert.equal(evalPass.outcome, 'pass')
    assert.equal(evalPass.results[0]?.outcome, 'pass')
    assert.equal(evalPass.results[0]?.actual, 0.8)

    // Family pooled passRate also uses pass / counted, not meanScore.
    const caseEntry = (i: number) =>
      ({
        id: `a::case-${i}`,
        file: 'a.eval.ts',
        name: `case-${i}`,
        family: { id: 'a', name: 'a', case: i, cases: 2 },
        gated: true,
        gates: [{ kind: 'pass-rate', rate: 0.75, source: 'eval', outcome: 'fail' }],
        outcome: 'fail',
        cells: [
          {
            key: 'c',
            role: 'single',
            agent: { id: 'fake', harness: 'fake', model: 'm' },
            sandbox: 'fake',
            trials: 4,
            pass: 0,
            fail: 4,
            infraError: 0,
            skipped: 0,
            passRate: 0,
            scores: { meanScore: 0.79, passAtK: 0, passHatK: 0 },
            outcome: 'fail',
          },
        ],
        trials: Array.from({ length: 4 }, (_, n) => ({
          cell: 'c',
          n: n + 1,
          outcome: 'fail',
          score: 0.79,
          judgements: [],
          activity: { tools: 1, fileEdits: 0 },
          timings: { agentMs: 100 },
          finalState: { changedFiles: [], files: {} },
        })),
      }) as unknown as EvalEntry
    const [fam] = familiesOf([caseEntry(0), caseEntry(1)], () => undefined)
    assert.equal(fam?.outcome, 'fail')
    assert.equal(fam?.rates[0]?.rate, 0)
  })

  test('cellMetrics computes medians on skewed values, passing medians, pass@k, and costPerSuccess', () => {
    const mk = (
      outcome: Outcome,
      {
        llmCalls,
        tools,
        durationMs,
        costUsd,
      }: { llmCalls?: number; tools: number; durationMs: number; costUsd?: number },
    ) => ({
      outcome,
      durationMs,
      judgements: [],
      activity: { tools, fileEdits: 0, ...(llmCalls !== undefined ? { llmCalls } : {}) },
      ...(costUsd !== undefined ? { cost: { usd: costUsd, inputTokens: 0, outputTokens: 0 } } : {}),
    })

    // Skewed values: [1, 2, 100] -> median 2 (mean would be 34.33);
    // Passing trials: [1, 100] -> median 50.5;
    // Counted = 5 trials (2 pass, 3 fail) + 1 infra_error that incurred $2 cost.
    const trials = [
      mk('pass', { llmCalls: 1, tools: 2, durationMs: 100, costUsd: 1 }),
      mk('fail', { llmCalls: 2, tools: 4, durationMs: 200, costUsd: 1 }),
      mk('pass', { llmCalls: 100, tools: 100, durationMs: 10000, costUsd: 1 }),
      mk('fail', { llmCalls: 2, tools: 4, durationMs: 200, costUsd: 1 }),
      mk('fail', { llmCalls: 2, tools: 4, durationMs: 200, costUsd: 1 }),
      mk('infra_error', { llmCalls: 50, tools: 50, durationMs: 5000, costUsd: 2 }),
    ]

    const m = cellMetrics(trials as unknown as Parameters<typeof cellMetrics>[0])
    assert.equal(m.passRate, 2 / 5)
    // All counted llmCalls: [1, 2, 2, 2, 100] -> median 2
    assert.equal(m.steps, 2)
    // Passing llmCalls: [1, 100] -> median 50.5
    assert.equal(m.passingSteps, 50.5)
    // All counted tools: [2, 4, 4, 4, 100] -> median 4
    assert.equal(m.toolCalls, 4)
    // Passing tools: [2, 100] -> median 51
    assert.equal(m.passingToolCalls, 51)
    // All counted durationMs: [100, 200, 200, 200, 10000] -> median 200
    assert.equal(m.durationMs, 200)
    // Passing durationMs: [100, 10000] -> median 5050
    assert.equal(m.passingDurationMs, 5050)
    // Hypergeometric pass@k for n=5, c=2:
    // pass@1 = 1 - C(3,1)/C(5,1) = 1 - 3/5 = 0.4
    // pass@3 = 1 - C(3,3)/C(5,3) = 1 - 1/10 = 0.9
    // pass@5 = 1 - 0 = 1 (since n - c = 3 < 5)
    near(m.passAtK[1] ?? -1, 0.4, 'pass@1')
    near(m.passAtK[3] ?? -1, 0.9, 'pass@3')
    near(m.passAtK[5] ?? -1, 1, 'pass@5')
    // Total cost across all 6 trials (including $2 infra_error) = $7; 2 passes -> $3.50/success
    assert.equal(m.costPerSuccess, 3.5)

    // rerollRecord() preserves cell.cost for costPerSuccess even when trials don't carry per-trial cost.
    const rec = {
      schemaVersion: 4,
      evals: [
        {
          id: 'e',
          file: 'a.eval.ts',
          name: 'e',
          gated: true,
          gates: [{ kind: 'all-pass', source: 'eval', outcome: 'fail' }],
          outcome: 'fail',
          cells: [
            {
              key: 'c',
              role: 'single',
              agent: { id: 'fake', harness: 'fake', model: 'm' },
              sandbox: 'fake',
              trials: 3,
              pass: 1,
              fail: 1,
              infraError: 1,
              skipped: 0,
              passRate: 0.5,
              cost: { agent: { usd: 6 }, judge: { usd: 0 } },
              outcome: 'fail',
            },
          ],
          trials: [
            {
              cell: 'c',
              n: 1,
              outcome: 'pass',
              durationMs: 100,
              turns: [],
              judgements: [],
              activity: { llmCalls: 1, tools: 1, fileEdits: 0 },
              finalState: { changedFiles: [], files: {} },
            },
            {
              cell: 'c',
              n: 2,
              outcome: 'fail',
              durationMs: 200,
              turns: [],
              judgements: [],
              activity: { llmCalls: 2, tools: 2, fileEdits: 0 },
              finalState: { changedFiles: [], files: {} },
            },
            {
              cell: 'c',
              n: 3,
              outcome: 'infra_error',
              durationMs: 9000,
              turns: [],
              judgements: [],
              activity: { llmCalls: 99, tools: 99, fileEdits: 0 },
              finalState: { changedFiles: [], files: {} },
            },
          ],
        },
      ],
    } as unknown as Parameters<typeof rerollRecord>[0]
    rerollRecord(rec)
    assert.equal(rec.evals[0]?.cells[0]?.metrics?.costPerSuccess, 6)
    assert.equal(rec.evals[0]?.cells[0]?.metrics?.steps, 1.5)
    assert.equal(rec.evals[0]?.cells[0]?.metrics?.passingSteps, 1)
  })

  test('gate helpers construct the expected shapes and resolveEvalGates merges eval and suite gates', () => {
    assert.deepEqual(allPass(), { kind: 'all-pass' })
    assert.deepEqual(anyPass(), { kind: 'any-pass' })
    assert.deepEqual(passRate(0.7), { kind: 'pass-rate', rate: 0.7 })
    assert.deepEqual(minLift(0.1), { kind: 'min-lift', min: 0.1 })
    assert.deepEqual(resolveEvalGates(undefined, undefined), {
      gated: false,
      gates: [],
      droppedMinLift: false,
    })
    assert.deepEqual(resolveEvalGates(allPass(), undefined), {
      gated: true,
      gates: [{ kind: 'all-pass', source: 'eval' }],
      droppedMinLift: false,
    })
    assert.deepEqual(resolveEvalGates(allPass(), false), {
      gated: false,
      gates: [],
      droppedMinLift: false,
    })
    assert.deepEqual(
      resolveEvalGates([passRate(0.8), minLift(0.1)], undefined, { compareStripped: true }),
      {
        gated: true,
        gates: [{ kind: 'pass-rate', rate: 0.8, source: 'eval' }],
        droppedMinLift: true,
      },
    )
  })

  test('scores: the mean, pass@k and pass^k over the counted trials', () => {
    const at = (outcome: Outcome, score?: number) => ({
      outcome,
      ...(score !== undefined ? { score } : {}),
    })
    assert.deepEqual(
      scoresOf([at('pass', 0.9), at('fail', 0.3), at('infra_error'), at('skipped')]),
      {
        meanScore: 0.6,
        passAtK: 1,
        passHatK: 0,
      },
    )
    assert.deepEqual(scoresOf([at('pass'), at('pass')]), { meanScore: 1, passAtK: 1, passHatK: 1 })
    assert.deepEqual(scoresOf([at('infra_error')]), {
      meanScore: null,
      passAtK: null,
      passHatK: null,
    })
  })

  test('evaluateGates checks cell and lift gates', () => {
    const passing = evaluateGates(
      [{ kind: 'pass-rate', rate: 0.75, source: 'eval' }],
      [{ role: 'single', pass: 3, fail: 1, passRate: 0.75, outcome: 'pass' }],
    )
    assert.equal(passing.outcome, 'pass')
    assert.equal(passing.results[0]?.outcome, 'pass')
    const failing = evaluateGates(
      [{ kind: 'pass-rate', rate: 0.8, source: 'eval' }],
      [{ role: 'single', pass: 3, fail: 1, passRate: 0.75, outcome: 'fail' }],
    )
    assert.equal(failing.outcome, 'fail')
    assert.equal(failing.results[0]?.outcome, 'fail')
  })

  test('the gate option accepts allPass(), anyPass(), passRate(r), minLift(m), false, or an array', () => {
    assert.deepEqual(resolveEvalGates(allPass(), undefined).gates, [
      { kind: 'all-pass', source: 'eval' },
    ])
    assert.deepEqual(resolveEvalGates(anyPass(), undefined).gates, [
      { kind: 'any-pass', source: 'eval' },
    ])
    assert.deepEqual(resolveEvalGates(passRate(0.8), undefined).gates, [
      { kind: 'pass-rate', rate: 0.8, source: 'eval' },
    ])
    assert.deepEqual(resolveEvalGates([passRate(0.8), minLift(0.1)], undefined).gates, [
      { kind: 'pass-rate', rate: 0.8, source: 'eval' },
      { kind: 'min-lift', min: 0.1, source: 'eval' },
    ])
    assert.deepEqual(resolveEvalGates(passRate(0.8), minLift(0.1)).gates, [
      { kind: 'pass-rate', rate: 0.8, source: 'eval' },
      { kind: 'min-lift', min: 0.1, source: 'suite' },
    ])
  })
})

describe('fingerprints and keys', () => {
  test('a cell fingerprint is the hash of its parts, so each part can be compared', () => {
    const parts: FingerprintParts = {
      sources: 'a',
      harness: 'b',
      environment: null,
      image: null,
      agentCli: null,
      judge: 'c',
      context: 'd',
    }
    const hash = createHash('sha256').update(JSON.stringify(parts)).digest('hex')
    assert.equal(fingerprintOf(parts), hash)
    assert.notEqual(fingerprintOf({ ...parts, judge: 'other' }), hash, 'twin: a part changes it')
  })

  test('judgment keys follow position and question', () => {
    assert.equal(judgmentKey(0, 'q'), judgmentKey(0, 'q'))
    assert.notEqual(judgmentKey(0, 'q'), judgmentKey(1, 'q'))
    assert.notEqual(judgmentKey(0, 'q'), judgmentKey(0, 'q?'))
    assert.match(judgmentKey(2, 'q'), /^2:[0-9a-f]{12}$/)
  })
})

describe("an eval's source", () => {
  const body = 'a'.repeat(64)

  test('canonical JSON sorts keys, drops undefined, and reads a function as its source', () => {
    assert.equal(canonicalJson({ b: 1, a: [undefined, 2], c: undefined }), '{"a":[null,2],"b":1}')
    assert.equal(canonicalJson({ f: () => 1 }), '{"f":"() => 1"}')
    const env = defineEnvironment('skilled', { files: { 'a.txt': 'a' } })
    assert.equal(canonicalJson({ env }), '{"env":{"environment":"skilled"}}')
  })

  test('the options hash leaves out tags, runs, timeout, revision and gate, and reads harnesses and sandboxes by id', () => {
    const base = optionsHash([{ pin: ['agents'] }])
    const unhashed = { tags: ['slow'], trials: 5, timeout: '2m', revision: 3, gate: allPass() }
    assert.equal(optionsHash([{ pin: ['agents'], ...unhashed }]), base)
    assert.equal(optionsHash([{}, { pin: ['agents'] }]), base, 'an option-less group adds nothing')
    assert.equal(optionsHash([{ trials: 2 }, { pin: ['agents'] }]), base, "a group's runs too")
    assert.notEqual(optionsHash([{ pin: ['trials'] }]), base, 'twin: another option changes it')
    assert.notEqual(
      optionsHash([{ pin: ['agents'] }, { pin: ['agents'] }]),
      base,
      'a group level is its own',
    )
    const at = (dir: string) => ({
      sandbox: { kind: 'docker' as const, dockerfile: join(dir, 'docker', 'Dockerfile') },
    })
    assert.equal(optionsHash([at('/one')]), optionsHash([at('/two')]), 'no host paths')
  })

  test('the sources part covers the source and revision, and 2 is not "2"', () => {
    const source = { body, options: 'b'.repeat(64) }
    const file = [{ path: 'evals/a.eval.ts', sha256: 'd'.repeat(64) }]
    const none = sourcesPart(source, undefined, file)
    assert.notEqual(sourcesPart(source, 2, file), none)
    assert.notEqual(sourcesPart(source, 2, file), sourcesPart(source, '2', file))
    assert.notEqual(sourcesPart({ ...source, case: 'c'.repeat(64) }, undefined, file), none)
    assert.equal(sourcesPart({ options: source.options, body }, undefined, []), none)
    const other = [{ path: 'evals/b.eval.ts', sha256: 'e'.repeat(64) }]
    assert.notEqual(
      sourcesPart(undefined, undefined, file),
      sourcesPart(undefined, undefined, other),
      'without a source, the eval file stands in',
    )
  })

  test('a body hashes its own source text; a bound function is refused', () => {
    const a = async () => {}
    const b = async () => {
      await Promise.resolve()
    }
    assert.notEqual(bodyHash(a, 'evals/a.eval.ts'), bodyHash(b, 'evals/b.eval.ts'))
    assert.throws(
      () => bodyHash(a.bind(null), 'evals/bound.eval.ts'),
      /evals\/bound\.eval\.ts's body is a bound or built-in function/,
    )
  })

  test("a case hashes as JSON data, and data JSON can't see is refused", () => {
    const at = 'evals/e.eval.ts case "a"'
    const hash = (item: unknown) => caseHash(caseJson(item, at), {})
    assert.equal(hash({ n: 1, s: 'x' }), hash({ s: 'x', n: 1 }))
    assert.notEqual(hash({ n: 1 }), hash({ n: 2 }), 'twin: another value')
    const env = defineEnvironment('skilled', {})
    assert.equal(hash({ env, at: new Date(0) }), hash({ env, at: new Date(0) }))
    for (const [value, what] of [
      [/hello/, 'a RegExp'],
      [new Map([['a', 1]]), 'a Map'],
      [new Set([1]), 'a Set'],
      [Number.NaN, 'NaN'],
      [Number.POSITIVE_INFINITY, 'Infinity'],
    ] as const) {
      assert.throws(
        () => caseJson({ want: value }, at),
        new RegExp(`^UsageError: evals/e\\.eval\\.ts case "a": .* \\(it holds ${what}\\)`),
      )
    }
  })

  test('a case hashes with its secrets masked, and as its text when it holds none', () => {
    const env = { DB_PASSWORD: 'hunter2hunter2' }
    const text = caseJson({ password: 'hunter2hunter2', n: 1 }, 'evals/e.eval.ts case "a"')
    assert.notEqual(caseHash(text, env), sha256(text), 'the raw case would confirm a guess')
    assert.equal(caseHash(text, env), sha256('{"n":1,"password":"[REDACTED]"}'))
    assert.equal(
      caseHash(text, env),
      caseHash(caseJson({ password: 'rotated-secret-value', n: 1 }, 'e'), {
        DB_PASSWORD: 'rotated-secret-value',
      }),
      'a rotated secret keeps the hash',
    )
    const token = `ghp_${'Q'.repeat(36)}`
    assert.equal(caseHash(JSON.stringify({ k: token }), {}), sha256('{"k":"[REDACTED]"}'))
    const plain = caseJson({ s: 'café', n: [1, 2] }, 'e')
    assert.equal(caseHash(plain, env), sha256(plain), 'a case without secrets keeps its hash')
    const declared = caseJson({ conn: 'pgpass1' }, 'e')
    assert.equal(caseHash(declared, {}, ['pgpass1']), sha256('{"conn":"[REDACTED]"}'))
    assert.equal(caseHash(declared, {}), sha256(declared), 'twin: only its secret() masks it')
  })
})

describe('CI pull request provenance', () => {
  test('GitHub pull_request runs record the number and base branch', () => {
    const r = runnerInfo({
      CI: 'true',
      GITHUB_ACTIONS: 'true',
      GITHUB_REF: 'refs/pull/42/merge',
      GITHUB_BASE_REF: 'main',
    })
    assert.equal(r.kind, 'ci')
    assert.deepEqual(r.kind === 'ci' ? r.pr : null, { number: 42, baseRef: 'main' })
  })

  test('push runs and GitLab merge requests', () => {
    const push = runnerInfo({ CI: 'true', GITHUB_ACTIONS: 'true', GITHUB_REF: 'refs/heads/main' })
    assert.equal(push.kind === 'ci' ? push.pr : 'x', null)
    const gl = runnerInfo({
      CI: 'true',
      GITLAB_CI: 'true',
      CI_MERGE_REQUEST_IID: '7',
      CI_MERGE_REQUEST_TARGET_BRANCH_NAME: 'develop',
    })
    assert.deepEqual(gl.kind === 'ci' ? gl.pr : null, { number: 7, baseRef: 'develop' })
  })
})

describe('compare question pairs', () => {
  const side = (
    harness: string,
    environment: string,
    run: number,
    checksPassed = true,
  ): PairTrial => ({
    harness,
    environment,
    run,
    diff: `diff --git a/${harness}-${environment}-${run}.txt b/${harness}-${environment}-${run}.txt\n+${harness}\n`,
    checksPassed,
    turns: [{ prompt: 'Write the file.', text: `Done on ${harness}.` }],
  })
  const matrix = (harnesses: string[], environments: string[], runs: number) =>
    harnesses.flatMap((h) =>
      environments.flatMap((a) => Array.from({ length: runs }, (_, i) => side(h, a, i + 1))),
    )
  const fake = (vote: FakeExplainModel['vote']): FakeExplainModel => ({
    kind: 'fake-explain',
    vote,
  })
  const ask = (pairs: ReturnType<typeof pairsOf>, vote: FakeExplainModel['vote']) =>
    answerQuestion({
      question: 'Which is cleaner?',
      model: fake(vote),
      pairs,
      maxInputTokens: 20_000,
      maxOutputTokens: 100,
      state: { task: true, diff: true },
    })

  test('4 harnesses × 2 environments × N runs is 4N within pairs and 6N across pairs', () => {
    for (const n of [1, 3]) {
      const pairs = pairsOf(matrix(['h1', 'h2', 'h3', 'h4'], ['sdk', 'ui'], n))
      assert.equal(pairs.filter((p) => p.cut === 'within').length, 4 * n)
      assert.equal(
        pairs.filter((p) => p.cut === 'across').length,
        6 * n * 2,
        'six per environment per run',
      )
      for (const p of pairs) {
        assert.equal(p.a.run, p.b.run, 'a pair is one run')
        if (p.cut === 'within') assert.equal(p.a.harness, p.b.harness)
        else assert.equal(p.a.environment, p.b.environment)
      }
    }
  })

  test('acrossOf: environment keeps environment pairs; agent keeps harness pairs', () => {
    const trials = matrix(['h1', 'h2', 'h3', 'h4'], ['sdk', 'ui'], 2)
    const environment = pairsOf(trials, acrossOf('environment'))
    const harness = pairsOf(trials, acrossOf('agent'))
    const both = pairsOf(trials, acrossOf())
    assert.equal(environment.length, 8)
    assert.ok(environment.every((p) => p.cut === 'within'))
    assert.equal(harness.length, 24)
    assert.ok(harness.every((p) => p.cut === 'across'))
    assert.deepEqual(
      both.map((p) => p.cut),
      [...environment, ...harness].map((p) => p.cut),
    )
    assert.equal(pairsOf(trials).length, both.length)
  })

  test('the baseline environment is a within a harness, whichever trial came first', () => {
    const [pair] = pairsOf([
      side('h', 'variant', 1),
      { ...side('h', 'baseline', 1), baseline: true },
    ])
    assert.deepEqual([pair?.a.environment, pair?.b.environment], ['baseline', 'variant'])
  })

  test('a trial that failed its checks is in no pair', () => {
    const trials = matrix(['h1', 'h2'], ['sdk', 'ui'], 2)
    const failed = trials.find((a) => a.harness === 'h2' && a.environment === 'ui' && a.run === 2)
    if (failed) failed.checksPassed = false
    const pairs = pairsOf(trials)
    assert.ok(!pairs.some((p) => p.a === failed || p.b === failed))
    // Without it, h2's run-2 environments and run 2's ui harnesses have no pair; the rest stand.
    assert.equal(pairs.filter((p) => p.cut === 'within').length, 3)
    assert.equal(pairs.filter((p) => p.cut === 'across').length, 3)
  })

  test("checks held: a pass, or a fail only on the judge; a failed check or an infra error didn't", () => {
    assert.equal(checksHeld('pass', null), true)
    assert.equal(checksHeld('fail', { kind: 'judge' }), true)
    assert.equal(checksHeld('fail', { kind: 'assertion' }), false)
    assert.equal(checksHeld('fail', null), false)
    assert.equal(checksHeld('infra_error', { kind: 'infra' }), false)
  })

  test('fakeAnalysis() without a vote calls every pair a tie', async () => {
    const answer = await ask(pairsOf(matrix(['h'], ['sdk', 'ui'], 2)), undefined)
    assert.deepEqual(
      answer.votes.map((v) => v.winner),
      ['tie', 'tie', 'tie', 'tie'],
    )
    assert.deepEqual(answer.rates, [])
  })

  test('every pair is sent twice, swapped, and each pick maps back to its name', async () => {
    const pairs = pairsOf(matrix(['h1', 'h2'], ['sdk', 'ui'], 1))
    const seen: BlindPair[] = []
    const answer = await ask(pairs, (p) => {
      seen.push(p)
      return 'A'
    })
    assert.equal(answer.error, undefined)
    assert.equal(answer.votes.length, pairs.length * 2)
    assert.equal(seen.length, pairs.length * 2)
    for (const pair of pairs) {
      const votes = answer.votes.filter(
        (v) =>
          v.cut === pair.cut &&
          v.run === pair.run &&
          (pair.cut === 'within' ? v.harness === pair.harness : v.environment === pair.environment),
      )
      assert.deepEqual(
        votes.map((v) => [v.swapped, v.winner]),
        [
          [false, pair.cut === 'within' ? pair.a.environment : pair.a.harness],
          [true, pair.cut === 'within' ? pair.b.environment : pair.b.harness],
        ],
        'always picking the first slot picks each side once',
      )
      const [first, second] = [
        blindPair('Which is cleaner?', pair, false, 20_000, { state: TASK_AND_DIFF }),
        blindPair('Which is cleaner?', pair, true, 20_000, { state: TASK_AND_DIFF }),
      ]
      assert.deepEqual(first.a, second.b)
      assert.deepEqual(first.b, second.a)
      assert.ok(first.a.diff?.includes(`+${pair.a.harness}`), 'a pair is two diffs')
      assert.deepEqual(Object.keys(first.a), ['diff'], 'a side is its diff, the task shared')
    }
  })

  test('the labels and prompt name no environment or harness', () => {
    const [pair] = pairsOf([
      side('secret-harness', 'environment-x', 1),
      side('secret-harness', 'environment-y', 1),
    ])
    assert.ok(pair)
    const blind = blindPair(
      'Which?',
      { ...pair, a: { ...pair.a, diff: '+one\n' }, b: { ...pair.b, diff: '+two\n' } },
      false,
      20_000,
      { state: TASK_AND_DIFF },
    )
    for (const name of [
      'secret-harness',
      'environment-x',
      'environment-y',
      'run 1',
      'baseline',
      'variant',
    ]) {
      assert.ok(!blind.prompt.includes(name), `${name} is not in the prompt`)
    }
    assert.match(blind.prompt, /<trial label="A">\n<diff>\n\+one\n\n<\/diff>\n<\/trial>/)
    assert.match(blind.prompt, /<task>\nWrite the file\.\n<\/task>/)
  })

  test('each side shows only the inputs the question turns on', () => {
    const [pair] = pairsOf([side('h', 'environment-x', 1), side('h', 'environment-y', 1)])
    assert.ok(pair)
    const two = {
      ...pair,
      a: {
        ...pair.a,
        turns: [
          { prompt: 'Write the file.', text: 'I wrote it, beautifully.' },
          { prompt: 'Now test it.', text: 'Tests pass.' },
        ],
        checks: [{ command: 'npm test', exitCode: 0, stdout: '14 passing\n', stderr: '' }],
      },
      b: { ...pair.b, turns: [{ prompt: 'Write the file.', text: 'Done.' }] },
    }
    const plain = blindPair('Which?', two, false, 20_000, { state: TASK_AND_DIFF })
    assert.ok(!plain.prompt.includes('beautifully'), 'no final message unless output is on')
    assert.ok(!plain.prompt.includes('<files>'), 'no file list unless files is on')
    assert.match(
      plain.prompt,
      /<turn n="1">\n<task>\nWrite the file\./,
      'prompts differ: each side has its own',
    )
    const shown = blindPair('Which?', two, false, 20_000, {
      state: resolveQuestionState({
        task: true,
        output: true,
        turns: 'last',
        checks: ['npm test'],
      }),
    })
    assert.deepEqual(shown.a, {
      task: 'Now test it.',
      output: 'Tests pass.',
      checks: [{ command: 'npm test', exitCode: 0, stdout: '14 passing\n', stderr: '' }],
    })
    assert.deepEqual(shown.b, {
      task: 'Write the file.',
      output: 'Done.',
      checks: [{ command: 'npm test', notRun: true }],
    })
    assert.match(shown.prompt, /\$ npm test → not run/)
    assert.ok(!shown.prompt.includes('<diff>'))
  })

  test('canary: an input left off is not shown', () => {
    const [pair] = pairsOf([side('h', 'x', 1), side('h', 'y', 1)])
    assert.ok(pair)
    const blind = blindPair('Which?', pair, false, 20_000, {
      state: resolveQuestionState({ task: true, output: true }),
    })
    assert.equal(blind.a.diff, undefined)
    assert.notEqual(
      blind.a.diff,
      blindPair('Which?', pair, false, 20_000, { state: TASK_AND_DIFF }).a.diff,
    )
  })

  test("artifacts send each side's own capture of that name, labeled by position", async () => {
    const png = (n: number) => new Uint8Array([0x89, 0x50, 0x4e, 0x47, n])
    const [pair] = pairsOf([
      {
        ...side('h', 'environment-x', 1),
        diff: '+one\n',
        captures: [{ name: 'home-of-environment-x', data: png(1) }],
      },
      {
        ...side('h', 'environment-y', 1),
        diff: '+two\n',
        captures: [{ name: 'home-of-environment-y', data: png(2) }],
      },
    ])
    assert.ok(pair)
    const both = blindPair('Which?', pair, false, 20_000, {
      state: TASK_AND_DIFF,
      artifacts: true,
    })
    assert.deepEqual(both.a.artifacts, [
      { label: 'Trial A, screenshot 1 of 1', mediaType: 'image/png', bytes: 5 },
    ])
    for (const name of [
      'home-of-environment-x',
      'home-of-environment-y',
      'environment-x',
      'environment-y',
    ]) {
      assert.ok(!both.prompt.includes(name), `${name} is not in the prompt`)
    }
    const named = blindPair('Which?', pair, true, 20_000, {
      state: TASK_AND_DIFF,
      artifacts: ['home-of-environment-x'],
    })
    assert.deepEqual(named.b.artifacts, [
      { label: 'Trial B, screenshot 1 of 1', mediaType: 'image/png', bytes: 5 },
    ])
    assert.deepEqual(named.a.artifacts, [{ label: 'Trial A, screenshot 1 of 1', missing: true }])
    const request = questionRequest(
      blindInput('Which?', pair, true, 20_000, { state: TASK_AND_DIFF, artifacts: true }),
    )
    assert.ok('messages' in request)
    assert.deepEqual(
      request.messages[0]?.content.map((part) =>
        part.type === 'file' ? [...(part.data as Uint8Array)].at(-1) : part.text.split('\n')[0],
      ),
      ['Question: Which?', 'Trial A, screenshot 1 of 1', 2, 'Trial B, screenshot 1 of 1', 1],
      "the prompt, then each side's screenshot after its label, in the order shown",
    )
    assert.match(request.system, /screenshots of its work/)
    assert.ok(
      !(
        'messages' in
        questionRequest(blindInput('Which?', pair, false, 20_000, { state: TASK_AND_DIFF }))
      ),
    )
    const answer = await answerQuestion({
      question: 'Which page is clearer?',
      model: { kind: 'fake-explain', vote: 'A' },
      pairs: [pair],
      maxInputTokens: 20_000,
      maxOutputTokens: 100,
      state: { task: true },
      artifacts: ['home-of-environment-x'],
    })
    assert.deepEqual(answer.artifacts, ['home-of-environment-x'])
    assert.deepEqual(
      answer.votes.map((v) => v.artifacts),
      [
        { a: ['home-of-environment-x'], b: [] },
        { a: ['home-of-environment-x'], b: [] },
      ],
      'names per named side, whichever order was shown',
    )
    const missing = await answerQuestion({
      question: 'Which page is clearer?',
      model: { kind: 'fake-explain', vote: 'A' },
      pairs: [pair],
      maxInputTokens: 20_000,
      maxOutputTokens: 100,
      artifacts: ['home'],
      state: { checks: ['npm tset'] },
    })
    assert.equal(
      missing.error,
      'question "Which page is clearer?" checks names a command no paired trial ran: "npm tset"',
    )
    assert.deepEqual(missing.votes, [])
  })

  test('rates count wins over decided votes; ties count for neither side', () => {
    const [pair] = pairsOf([side('h', 'sdk', 1), side('h', 'ui', 1)])
    assert.ok(pair)
    const votes = [
      voteOf('q', pair, false, 'B'),
      voteOf('q', pair, true, 'A'),
      voteOf('q', pair, false, 'tie'),
      voteOf('q', pair, true, 'B'),
    ]
    assert.deepEqual(
      votes.map((v) => v.winner),
      ['ui', 'ui', 'tie', 'sdk'],
    )
    assert.deepEqual(ratesOf(votes), [
      { cut: 'within', name: 'sdk', wins: 1, n: 3 },
      { cut: 'within', name: 'ui', wins: 2, n: 3 },
    ])
  })

  // Ben's UX question over three environments and three runs: his record's pooled line read no-skill 9/12,
  // current-skill 2/12, new-skill 7/12 and "0 ties", while 4 of the 9 pairs were decided by
  // which trial was shown first.
  test("head to head: a pair whose two orders disagree is a split, not a win each (Ben's UX votes)", () => {
    const environments = ['no-skill', 'current-skill', 'new-skill']
    const pairs = pairsOf(
      environments.flatMap((environment) =>
        [1, 2, 3].map((run) => ({
          ...side('cursor', environment, run),
          baseline: environment === 'no-skill',
        })),
      ),
    )
    // [unswapped pick, swapped pick] per pair and run, in pairsOf's order.
    const picks: Record<string, Array<['A' | 'B', 'A' | 'B']>> = {
      'no-skill current-skill': [
        ['A', 'B'],
        ['A', 'B'],
        ['A', 'A'],
      ],
      'no-skill new-skill': [
        ['A', 'A'],
        ['A', 'A'],
        ['A', 'B'],
      ],
      'current-skill new-skill': [
        ['B', 'A'],
        ['B', 'A'],
        ['A', 'A'],
      ],
    }
    const votes = pairs.flatMap((pair) => {
      const [x, y] = picks[`${pair.a.environment} ${pair.b.environment}`]?.[pair.run - 1] ?? [
        'A',
        'A',
      ]
      return [voteOf('UX', pair, false, x), voteOf('UX', pair, true, y)]
    })
    assert.deepEqual(
      ratesOf(votes).map((r) => `${r.name} ${r.wins}/${r.n}`),
      ['no-skill 9/12', 'current-skill 2/12', 'new-skill 7/12'],
      'the pooled rates Ben saw',
    )
    assert.deepEqual(
      pairTallies(votes).map((t) => [t.a, t.b, t.aWins, t.bWins, t.ties, t.splits, t.splitsFirst]),
      [
        ['no-skill', 'current-skill', 2, 0, 0, 1, 1],
        ['no-skill', 'new-skill', 1, 0, 0, 2, 2],
        ['current-skill', 'new-skill', 0, 2, 0, 1, 1],
      ],
    )
    assert.deepEqual(headToHeadLines(votes), [
      'within cursor: no-skill 2–0 current-skill (1 split) · no-skill 1–0 new-skill (2 splits) · current-skill 0–2 new-skill (1 split)',
    ])
    assert.equal(
      splitsLabel(pairTallies(votes)),
      '4/9 pairs split by order, all to the side shown first',
    )
  })

  test('canary: two environments get no head-to-head line, and orders that agree split nothing', () => {
    const pairs = pairsOf(matrix(['h'], ['sdk', 'ui'], 2))
    const votes = pairs.flatMap((pair) => [
      voteOf('q', pair, false, 'B'),
      voteOf('q', pair, true, pair.run === 1 ? 'A' : 'tie'),
    ])
    assert.deepEqual(headToHeadLines(votes), [])
    assert.deepEqual(
      pairTallies(votes).map((t) => [t.aWins, t.bWins, t.ties, t.splits]),
      [[0, 2, 0, 0]],
      'a tie beside a pick decides for the pick',
    )
    assert.equal(splitsLabel(pairTallies(votes)), '0/2 pairs split by order')
    assert.equal(splitsLabel([]), null)
  })

  test('a vote reason is stored, capped and sampled; empty is omitted', async () => {
    const [pair] = pairsOf([side('h', 'sdk', 1), side('h', 'ui', 1)])
    assert.ok(pair)
    const long = `${'x'.repeat(300)} tail`
    assert.equal(
      voteOf('q', pair, false, 'B', '  the skill writes Ahoy  ').reason,
      'the skill writes Ahoy',
    )
    assert.equal(voteOf('q', pair, false, 'B', '   ').reason, undefined)
    assert.equal(voteOf('q', pair, false, 'B').reason, undefined)
    const capped = voteOf('q', pair, false, 'B', long).reason
    assert.ok(capped)
    assert.ok(capped.length <= VOTE_REASON_CAP)
    assert.ok(capped.endsWith('…'))
    const answer = await ask(pairsOf(matrix(['h1'], ['sdk', 'ui'], 1)), {
      winner: 'A',
      reason: 'A added the file',
    })
    assert.ok(answer.votes.every((v) => v.reason === 'A added the file'))
    assert.deepEqual(sampleReasons(answer.votes), ['A added the file'])
  })

  test('a model error is kept on the answer, with no votes', async () => {
    const pairs = pairsOf(matrix(['h1'], ['sdk', 'ui'], 1))
    const answer = await ask(pairs, { error: 'quota exceeded' })
    assert.deepEqual(answer, {
      question: 'Which is cleaner?',
      model: 'fake',
      stateOptions: TASK_AND_DIFF,
      votes: [],
      rates: [],
      error: 'quota exceeded',
    })
  })

  test("a staged trial's checks held when it passed, or failed on a judge only", () => {
    const e = (state: EngineEval['state']) =>
      ({
        state,
        errors: [],
        trial: { cell: { key: 'h/sdk/fake', harness: 'h', environment: 'sdk' }, n: 2 },
      }) as unknown as EngineEval
    const record = (kind?: 'judge' | 'assertion') =>
      ({
        diff: { patch: '+x\n', files: [] },
        error: kind ? { kind, message: '' } : null,
        turns: [{ prompt: 'go' }],
        checks: [],
      }) as unknown as EvalRecord
    assert.equal(stagedTrial(e('passed'), record())?.checksPassed, true)
    assert.equal(stagedTrial(e('failed'), record('judge'))?.checksPassed, true)
    assert.equal(stagedTrial(e('failed'), record('assertion'))?.checksPassed, false)
    assert.equal(stagedTrial(e('skipped'), null)?.checksPassed, false)
    assert.deepEqual(stagedTrial(e('passed'), record()), {
      harness: 'h',
      environment: 'sdk',
      run: 2,
      diff: '+x\n',
      files: [],
      checksPassed: true,
      baseline: false,
      turns: [{ prompt: 'go', text: undefined, trajectory: undefined }],
      checks: [],
      id: 'h/sdk/fake#2',
      key: undefined,
    })
  })

  test('a passed trial whose turn crashed is an infra_error: no checks held, no questions', () => {
    const e = (state: EngineEval['state']) =>
      ({
        state,
        errors: [],
        trial: { cell: { key: 'h/sdk/fake', harness: 'h', environment: 'sdk' }, n: 1 },
      }) as unknown as EngineEval
    const record = (outcome: EvalRecord['outcome'], kind?: 'infra' | 'judge') =>
      ({
        outcome,
        diff: { patch: '', files: [] },
        error: kind ? { kind, message: 'Turn 0 ended with an error: boom' } : null,
        turns: [{ prompt: 'go' }],
        checks: [],
      }) as unknown as EvalRecord
    assert.equal(stagedTrial(e('passed'), record('infra_error', 'infra'))?.checksPassed, false)
    assert.equal(answerable(e('passed'), record('infra_error', 'infra')), false)
    assert.equal(answerable(e('failed'), record('infra_error', 'infra')), false)
    assert.equal(answerable(e('passed'), record('pass')), true)
    assert.equal(answerable(e('failed'), record('fail', 'judge')), true)
    assert.equal(answerable(e('passed'), null), false)
  })
})

describe('compare questions over multi-agent diffs', () => {
  const harnesses = ['cursor', 'claude-code', 'codex'] as const
  const environments = ['first-run', 'second-run'] as const
  const diffWithNewline =
    'diff --git a/hello.txt b/hello.txt\nnew file mode 100644\n--- /dev/null\n+++ b/hello.txt\n@@ -0,0 +1 @@\n+hello\n'
  const diffWithoutNewline =
    'diff --git a/hello.txt b/hello.txt\nnew file mode 100644\n--- /dev/null\n+++ b/hello.txt\n@@ -0,0 +1 @@\n+hello\n\\ No newline at end of file\n'
  const endsWithNewline = (diff: string) => !diff.includes('No newline at end of file')
  const newlineVote = (p: BlindPair): FakeVote =>
    endsWithNewline(p.a.diff ?? '') === endsWithNewline(p.b.diff ?? '')
      ? 'tie'
      : endsWithNewline(p.a.diff ?? '')
        ? 'A'
        : 'B'
  const sides: PairTrial[] = harnesses.flatMap((harness) =>
    environments.map((environment, i) => ({
      harness,
      environment,
      run: 1,
      diff: harness === 'codex' ? diffWithNewline : diffWithoutNewline,
      checksPassed: true,
      turns: [{ prompt: 'Create a file named hello.txt with "hello".' }],
      id: `${harness}-${i + 1}`,
    })),
  )
  const pairs = pairsOf(sides)

  test('within: each harness’s two runs; across: the three harnesses per run', () => {
    assert.ok(
      sides.every((s) => s.checksPassed),
      'every trial passed',
    )
    assert.deepEqual(
      pairs
        .filter((p) => p.cut === 'within')
        .map((p) => [p.harness, p.a.environment, p.b.environment]),
      harnesses.map((h) => [h, 'first-run', 'second-run']),
    )
    assert.deepEqual(
      pairs.filter((p) => p.cut === 'across').map((p) => [p.environment, p.a.harness, p.b.harness]),
      environments.flatMap((environment) => [
        [environment, 'cursor', 'claude-code'],
        [environment, 'cursor', 'codex'],
        [environment, 'claude-code', 'codex'],
      ]),
    )
  })

  test('each pair goes in both orders, blinded, with the two diffs', async () => {
    const seen: BlindPair[] = []
    const answer = await answerQuestion({
      question: 'Which ends hello.txt with a newline?',
      model: {
        kind: 'fake-explain',
        vote: (p) => {
          seen.push(p)
          return newlineVote(p)
        },
      },
      pairs,
      maxInputTokens: 20_000,
      maxOutputTokens: 100,
      state: { task: true, diff: true },
    })
    assert.equal(seen.length, pairs.length * 2)
    const names = [...harnesses, 'claude', 'composer', 'haiku', 'gpt-', ...environments]
    for (const [i, pair] of pairs.entries()) {
      const [first, second] = [seen[i * 2], seen[i * 2 + 1]] as [BlindPair, BlindPair]
      assert.ok(first.prompt.includes(patchForJudge(pair.a.diff).trimEnd()), 'A is the diff')
      assert.ok(first.prompt.includes(patchForJudge(pair.b.diff).trimEnd()), 'B is the diff')
      assert.deepEqual(first.a, second.b, 'the repeat swaps the order')
      assert.deepEqual(first.b, second.a)
      assert.match(first.prompt, /Create a file named hello\.txt/, 'the task both were given')
      for (const name of names) {
        assert.ok(!first.prompt.toLowerCase().includes(name), `${name} is not in the prompt`)
      }
    }
    assert.equal(answer.error, undefined)
    assert.equal(answer.votes.length, 18)
    assert.equal(answer.votes.filter((v) => v.swapped).length, 9)
    assert.equal(answer.votes.filter((v) => v.winner === 'tie').length, 10)
    assert.ok(
      answer.votes.filter((v) => v.winner !== 'tie').every((v) => v.winner === 'codex'),
      'the side with the newline wins in either order',
    )
    assert.deepEqual(answer.rates, [
      { cut: 'across', name: 'cursor', wins: 0, n: 4 },
      { cut: 'across', name: 'codex', wins: 8, n: 8 },
      { cut: 'across', name: 'claude-code', wins: 0, n: 4 },
    ])
  })
})
