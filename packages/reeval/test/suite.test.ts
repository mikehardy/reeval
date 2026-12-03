// `suiteResult`, the facts view-model: every corpus run builds one, three of them against JSON
// goldens (test/fixtures/suite/), the effect table, not-run checks and `reeval run --json`.
// REEVAL_UPDATE_SNAPSHOTS=1 rewrites the goldens; review the diff.
import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { biome } from '../scripts/schema/check.ts'
import { unfoldCases } from '../src/history/cases.ts'
import type { CheckTally, RunRecord } from '../src/history/types.ts'
import { render } from '../src/ui/layout.ts'
import { readableRecord } from '../src/view/record.ts'
import {
  checkEffect,
  type Effect,
  effectOf,
  factSegment,
  messageLine,
  type SuiteResult,
  suiteResult,
} from '../src/view/suite.ts'
import { fakeConfig, project, runCli } from './helpers.ts'
import { corpusEntries } from './support/corpus.ts'
import { testDir } from './support/fixture.ts'

const entries = corpusEntries()
const read = (raw: Record<string, unknown>) =>
  readableRecord(structuredClone(raw) as never) as RunRecord

/** Compares with the golden at `test/<path>`; REEVAL_UPDATE_SNAPSHOTS=1 writes it, as Biome formats it. */
function matchJson(path: string, value: unknown): void {
  const file = join(testDir, path)
  if (process.env.REEVAL_UPDATE_SNAPSHOTS === '1') {
    writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`)
    const r = biome(['format', '--write', file])
    assert.equal(r.status, 0, r.stderr + r.stdout)
    return
  }
  assert.ok(existsSync(file), `No golden at test/${path}. Write it with REEVAL_UPDATE_SNAPSHOTS=1.`)
  const golden = JSON.parse(readFileSync(file, 'utf8'))
  assert.deepEqual(value, golden, `test/${path} (REEVAL_UPDATE_SNAPSHOTS=1 rewrites it)`)
}

const pathsOf = (s: SuiteResult) =>
  s.files.flatMap((f) =>
    f.evals.flatMap((e) => [
      e.path,
      ...(e.cases ?? []).map((k) => k.path),
      ...(e.pooled ?? []).map((p) => p.path),
      ...[...(e.cells ?? []), ...(e.cases ?? []).flatMap((k) => k.cells)].flatMap((c) => [
        c.path,
        ...c.checks.map((k) => k.path),
      ]),
    ]),
  )

const cellsOf = (s: SuiteResult) =>
  s.files.flatMap((f) =>
    f.evals.flatMap((e) => [...(e.cells ?? []), ...(e.cases ?? []).flatMap((c) => c.cells)]),
  )

describe('suiteResult over the record corpus', () => {
  for (const entry of entries) {
    for (const run of entry.runs) {
      test(`${entry.name} ${run.runId}`, () => {
        const record = read(run.raw)
        const s = suiteResult(record)
        assert.equal(s.runId, record.runId)
        const paths = pathsOf(s)
        assert.equal(new Set(paths).size, paths.length, 'every path is unique')
        const evals = s.files.flatMap((f) => f.evals)
        for (const e of evals) {
          assert.equal((e.cells === null) !== (e.cases === null), true, 'cells or cases, not both')
          assert.equal(e.family, e.cases !== null)
        }
        // Each eval counts once, where its gate puts it.
        const t = s.tally
        assert.equal(t.evals, evals.length)
        assert.equal(
          t.passed + t.failed + t.reportOnly + t.infraError + t.canceled + t.skipped,
          t.evals,
        )
        assert.equal(t.errors, record.errors?.length ?? 0)
        assert.deepEqual(
          s.files.map((f) => f.path),
          [...s.files.map((f) => f.path)].sort(),
        )
        for (const c of cellsOf(s)) {
          assert.equal(c.trials, c.passed + c.failed + c.infraError + c.skipped, c.path)
        }
        assert.deepEqual(suiteResult(record), s, 'pure')
      })
    }
  }

  for (const name of ['baseline', 'with-layouts']) {
    test(`${name} matches test/fixtures/suite/${name}.json`, () => {
      const entry = entries.find((e) => e.name === name)
      assert.ok(entry, name)
      matchJson(
        `fixtures/suite/${name}.json`,
        Object.fromEntries(entry.runs.map((r) => [r.runId, suiteResult(read(r.raw))])),
      )
    })
  }
})

describe('effect', () => {
  const side = (pass: number, counted: number) => ({ pass, counted })
  const cases: Array<[string, Effect, ReturnType<typeof side>, ReturnType<typeof side>]> = [
    ['4 of 4 against 0 of 4 is better', 'better', side(4, 4), side(0, 4)],
    ['0 of 4 against 4 of 4 is worse', 'worse', side(0, 4), side(4, 4)],
    [
      '3 of 4 against 2 of 4 is better: the interval is the remark’s, not the direction’s',
      'better',
      side(3, 4),
      side(2, 4),
    ],
    ['4 of 4 against 4 of 4 is the same', 'same', side(4, 4), side(4, 4)],
    ['0 of 4 against 0 of 4 is the same', 'same', side(0, 4), side(0, 4)],
    ['1 of 1 against 0 of 1 is better at one run a side', 'better', side(1, 1), side(0, 1)],
    ['1 of 1 against 1 of 1 is the same at one run a side', 'same', side(1, 1), side(1, 1)],
    ['2 of 3 against 1 of 2 is better: rates, not counts', 'better', side(2, 3), side(1, 2)],
    ['1 of 2 against 2 of 4 is the same rate', 'same', side(1, 2), side(2, 4)],
  ]
  for (const [name, expected, variant, baseline] of cases) {
    test(name, () => {
      const t = (s: ReturnType<typeof side>): CheckTally => ({
        pass: s.pass,
        fail: s.counted - s.pass,
        error: 0,
        notRun: 0,
      })
      assert.equal(checkEffect(t(variant), t(baseline)), expected)
      assert.equal(effectOf(variant, baseline), expected)
    })
  }

  test('a side where the check never ran is not a fail: no effect, not better', () => {
    const notRun: CheckTally = { pass: 0, fail: 0, error: 0, notRun: 4 }
    const passed: CheckTally = { pass: 4, fail: 0, error: 0, notRun: 0 }
    const failed: CheckTally = { pass: 0, fail: 4, error: 0, notRun: 0 }
    assert.equal(checkEffect(passed, notRun), null)
    assert.equal(checkEffect(notRun, passed), null)
    // The same 4 trials, counted as fails, would be a difference.
    assert.equal(checkEffect(passed, failed), 'better')
  })

  test('not-run trials of a check that ran elsewhere are not counted', () => {
    const partly: CheckTally = { pass: 4, fail: 0, error: 0, notRun: 4 }
    const passed: CheckTally = { pass: 4, fail: 0, error: 0, notRun: 0 }
    assert.equal(checkEffect(partly, passed), 'same')
  })
})

describe('a record with checks that never ran', () => {
  const entry = entries.find((e) => e.name === 'with-layouts')
  const raw = entry?.runs.at(-1)?.raw as Record<string, unknown>

  /** A skill-compare record with named assertions and checks on both sides. */
  function withChecks(): RunRecord {
    const record = read(raw)
    const e = record.evals.find((x) => x.name === 'greets-in-the-house-style')
    assert.ok(e)
    e.cells = e.cells.filter((c) => c.key === 'fake/plain/fake' || c.key === 'fake/with-skill/fake')
    e.trials = e.trials.filter((a) => e.cells.some((c) => c.key === a.cell))
    for (const c of e.cells) {
      c.checks = [
        {
          label: 'house greeting',
          pass: c.role === 'baseline' ? 0 : c.trials,
          fail: c.role === 'baseline' ? c.trials : 0,
          error: 0,
          notRun: 0,
        },
      ]
    }
    for (const a of e.trials) {
      a.assertions = [
        {
          label: 'house greeting',
          matcher: 'toPass',
          status: a.cell === 'fake/plain/fake' ? 'fail' : 'pass',
          message: a.cell === 'fake/plain/fake' ? 'no Ahoy' : null,
        },
      ]
    }
    return record
  }

  /** The skill compare, with 4 counted trials an environment and the baseline's checks never reached. */
  function fourEach(): RunRecord {
    const record = withChecks()
    const e = record.evals.find((x) => x.name === 'greets-in-the-house-style')
    assert.ok(e)
    e.trials = e.trials.flatMap((a) => [1, 2, 3, 4].map((n) => ({ ...a, id: `${a.cell}#${n}`, n })))
    for (const c of e.cells) {
      const outcome = c.role === 'baseline' ? 'fail' : 'pass'
      Object.assign(c, {
        trials: 4,
        pass: outcome === 'pass' ? 4 : 0,
        fail: outcome === 'fail' ? 4 : 0,
      })
      c.checks = c.checks?.map((k) =>
        c.role === 'baseline'
          ? { label: k.label, pass: 0, fail: 0, error: 0, notRun: 4 }
          : { label: k.label, pass: 4, fail: 0, error: 0, notRun: 0 },
      )
      if (c.lift) {
        c.lift = {
          ...c.lift,
          baseline: { pass: 0, counted: 4 },
          variant: { pass: 4, counted: 4 },
          interval: { lo: 0.307, hi: 1, level: 0.95, method: 'newcombe-wilson' },
          withinNoise: false,
        }
      }
    }
    return record
  }

  test('a check no trial reached is not run, never 0 of N', () => {
    const s = suiteResult(fourEach())
    const e = s.files.flatMap((f) => f.evals).find((x) => x.name === 'greets-in-the-house-style')
    const [baseline, variant] = e?.cells ?? []
    assert.ok(baseline && variant)
    assert.equal(e?.across, 'change')
    assert.equal(baseline.baseline, true)
    assert.equal(variant.vs, baseline.key)
    for (const k of baseline.checks) {
      assert.deepEqual(k.outcome, { status: 'not run' })
      assert.equal(k.effect, null)
    }
    for (const k of variant.checks) {
      assert.equal(k.outcome.status, 'ran')
      assert.equal(k.effect, null, `${k.label}: the baseline never ran it`)
    }
    assert.equal(variant.effect, 'better')
    assert.deepEqual(variant.interval, { low: 0.307, high: 1 })
  })

  test('a baseline with no counted trial gives each variant check no effect', () => {
    const record = withChecks()
    const e = record.evals.find((x) => x.name === 'greets-in-the-house-style')
    const baseline = e?.cells.find((c) => c.key === 'fake/plain/fake')
    assert.ok(e && baseline)
    delete baseline.checks
    Object.assign(baseline, { pass: 0, fail: 0, infraError: baseline.trials })
    for (const a of e.trials) if (a.cell === baseline.key) a.outcome = 'infra_error'
    const s = suiteResult(record)
    const variant = cellsOf(s).find(
      (c) => c.key === 'fake/with-skill/fake' && c.path.includes('greets-in-the-house-style/'),
    )
    assert.ok(variant?.checks.length)
    assert.equal(variant.vs, baseline.key)
    for (const k of variant.checks) assert.equal(k.effect, null, k.label)
    const shown = cellsOf(s).find(
      (c) => c.key === baseline.key && c.path.includes('greets-in-the-house-style/'),
    )
    assert.deepEqual(
      shown?.checks.map((k) => [k.label, k.outcome.status]),
      variant.checks.map((k) => [k.label, 'not run']),
      'a cell with no counted trial lists every declared check as not run',
    )
  })

  test("a check's assertion is a failure's message before an error's", () => {
    const record = withChecks()
    const e = record.evals.find((x) => x.name === 'greets-in-the-house-style')
    const baseline = e?.cells.find((c) => c.key === 'fake/plain/fake')
    const trial = e?.trials.find((a) => a.cell === baseline?.key)
    const check = baseline?.checks?.[0]
    assert.ok(e && baseline && trial && check)
    const failed = trial.assertions?.find((x) => x.label === check.label)
    assert.ok(failed)
    Object.assign(failed, { status: 'fail', message: 'expected it to pass' })
    const errored = { ...trial, id: `${trial.id}-e`, n: trial.n + 1 }
    errored.assertions = [{ ...failed, status: 'error', message: "couldn't read it" }]
    e.trials.unshift(errored)
    const s = suiteResult(record)
    const k = cellsOf(s)
      .find((c) => c.key === baseline.key && c.path.includes('greets-in-the-house-style/'))
      ?.checks.find((x) => x.label === check.label)
    assert.equal(k?.outcome.status === 'ran' && k.outcome.assertion, 'expected it to pass')
  })

  test('effort is set only from 4 counted trials', () => {
    const s = suiteResult(fourEach())
    const four = cellsOf(s).filter(
      (c) => c.harness === 'fake' && c.path.includes('greets-in-the-house-style/'),
    )
    assert.ok(four.length)
    for (const c of four) assert.notEqual(c.effort, null, c.path)
    const one = withChecks()
    const ev = one.evals.find((x) => x.name === 'greets-in-the-house-style')!
    for (const c of ev.cells) Object.assign(c, { trials: 1, pass: 1, fail: 0 })
    ev.trials = ev.cells.map((c) => ev.trials.find((t) => t.cell === c.key)!)
    const oneSuite = suiteResult({ ...one, evals: [ev] })
    assert.ok(cellsOf(oneSuite).every((c) => c.effort === null))
  })

  test('a path segment escapes %, / and +', () => {
    assert.equal(factSegment('a/b+c%d'), 'a%2Fb%2Bc%25d')
    const s = suiteResult(withChecks())
    const cell = cellsOf(s).find(
      (c) => c.key === 'fake/plain/fake' && c.path.includes('greets-in-the-house-style/'),
    )
    assert.ok(cell)
    assert.equal(cell.path, 'greets-in-the-house-style/fake+plain+fake')
  })
})

describe('outcomes the record alone has', () => {
  const layouts = entries.find((e) => e.name === 'with-layouts')
  const raw = layouts?.runs.at(-1)?.raw as Record<string, unknown>
  const evalOf = (s: SuiteResult, name: string) =>
    s.files.flatMap((f) => f.evals).find((e) => e.name === name || e.template === name)
  const text = (s: SuiteResult) => render(s, null, { color: false, verbose: false }).join('\n')

  /** An interrupted run, its `writes-greet-js` trial canceled mid-turn. */
  function interrupted(): RunRecord {
    const record = read(raw)
    record.status = 'interrupted'
    const e = record.evals.find((x) => x.name === 'writes-greet-js')
    const [cell] = e?.cells ?? []
    const [trial] = e?.trials ?? []
    assert.ok(e && cell && trial)
    e.outcome = 'fail'
    Object.assign(cell, { outcome: 'fail', pass: 0, fail: 1 })
    Object.assign(trial, {
      outcome: 'fail',
      error: { kind: 'aborted', message: 'The run was canceled' },
      assertions: [],
    })
    return record
  }

  test('an eval whose only failed trials were canceled is canceled, not a fail', () => {
    const before = suiteResult(read(raw)).tally
    const s = suiteResult(interrupted())
    assert.equal(evalOf(s, 'writes-greet-js')?.outcome, 'canceled')
    assert.equal(s.tally.canceled, 1)
    assert.equal(s.tally.failed, before.failed, 'canary: the real misses still count as misses')
    assert.equal(s.tally.passed + s.tally.reportOnly, before.passed + before.reportOnly - 1)
    assert.equal(s.outcome, 'skipped', 'an interrupted run, as its exit code 130 has it')
    assert.match(text(s), /^○ writes-greet-js +canceled$/m)
    assert.match(text(s), /^\d+ evals · .* · 1 canceled · \d+ skipped$/m)
  })

  test('a real failure beside a canceled trial is still a fail', () => {
    const record = interrupted()
    const e = record.evals.find((x) => x.name === 'writes-greet-js')
    const [trial] = e?.trials ?? []
    assert.ok(e && trial)
    e.trials.push({
      ...trial,
      id: `${trial.id}-2`,
      n: 2,
      error: { kind: 'assertion', message: 'writes-greet-js: expected it to exist' },
    })
    assert.equal(evalOf(suiteResult(record), 'writes-greet-js')?.outcome, 'fail')
  })

  test('an error outside any trial fails the outcome, is listed and leads the tally', () => {
    const record = read(raw)
    assert.equal(suiteResult(record).errors.length, 0)
    record.errors = ['evals/a.eval.ts: Cannot find module ./missing.ts']
    const s = suiteResult(record)
    assert.equal(s.outcome, 'fail')
    assert.deepEqual(s.errors, record.errors)
    assert.equal(s.tally.errors, 1)
    const lines = render(s, null, { color: false, verbose: false })
    assert.equal(lines[0], 'error: evals/a.eval.ts: Cannot find module ./missing.ts')
    assert.match(lines.at(-1) ?? '', /^1 run error · \d+ evals · /)
  })

  const family = 'greets-in-the-house-style-2'
  const familyId = 'greets-in-the-house-style-2'

  test("a family's first case with no counted trial lists the checks its other cases ran", () => {
    const record = unfoldCases(read(raw))
    const cases = record.evals.filter((e) => e.family?.id === familyId)
    for (const c of cases) {
      for (const cell of c.cells) {
        cell.checks = [
          { label: 'house greeting', pass: cell.pass, fail: cell.fail, error: 0, notRun: 0 },
        ]
      }
      for (const a of c.trials) {
        a.assertions = [
          {
            label: 'house greeting',
            matcher: 'toPass',
            status: a.outcome === 'pass' ? 'pass' : 'fail',
            message: null,
          },
        ]
      }
    }
    const [first] = cases.filter((e) => e.family?.case === 0)
    assert.ok(first)
    for (const a of first.trials) {
      Object.assign(a, { outcome: 'infra_error', assertions: [] })
      a.error = { kind: 'infra', message: 'Docker is not running' }
    }
    for (const c of first.cells) {
      delete c.checks
      Object.assign(c, { pass: 0, fail: 0, infraError: c.trials, outcome: 'infra_error' })
    }
    const k = evalOf(suiteResult(record), family)?.cases?.[0]
    assert.equal(k?.label, 'Ada')
    for (const cell of k?.cells ?? []) {
      assert.deepEqual(
        cell.checks.map((x) => [x.label, x.outcome.status]),
        [['house greeting', 'not run']],
        cell.key,
      )
    }
  })

  test("a family's case that hasn't run in a stopped run says not run; a declared skip doesn't", () => {
    const record = unfoldCases(read(raw))
    record.status = 'budget'
    const [first] = record.evals.filter((e) => e.family?.id === familyId && e.family.case === 0)
    assert.ok(first)
    first.outcome = 'skipped'
    for (const a of first.trials) Object.assign(a, { outcome: 'skipped', error: null })
    const [k, other] = evalOf(suiteResult(record), family)?.cases ?? []
    assert.deepEqual([k?.notRun, other?.notRun], [true, false])
    assert.match(text(suiteResult(record)), /^ {2}#Ada +not run$/m)
    first.skip = true
    assert.equal(evalOf(suiteResult(record), family)?.cases?.[0]?.notRun, false)
    assert.doesNotMatch(text(suiteResult(record)), /#Ada +not run/)
  })

  test("a family's pooled environment and columns come from any case, not only the first", () => {
    const record = unfoldCases(read(raw))
    const [first] = record.evals.filter((e) => e.family?.id === familyId && e.family.case === 0)
    assert.ok(first)
    const variant = 'fake/with-skill/fake'
    first.cells = first.cells.filter((c) => c.key !== variant)
    first.trials = first.trials.filter((a) => a.cell !== variant)
    const s = suiteResult(record)
    const e = evalOf(s, family)
    assert.deepEqual(
      e?.pooled?.map((p) => p.path.split('/').at(-1)),
      ['fake+with-skill+fake'],
      'the pooled path names the cell, read from a later case',
    )
    const block =
      text(s)
        .split('\n\n')
        .find((b) => b.includes(family)) ?? ''
    assert.match(
      block,
      /^ {2}with-skill +100% \(3\/3\) .*\+100 pts · helped$/m,
      'the pooled row has the variant',
    )
  })

  test("a family's questions are every case's, summed over the cases that answered them", () => {
    const asked = [
      {
        mode: 'pairwise' as const,
        question: 'Which approach was clearer?',
        model: 'fake',
        costUsd: 0.01,
        durationMs: 100,
        tokens: { input: 10, output: 5 },
        toolCalls: 1,
        pairs: [
          {
            agentId: 'fake',
            baseline: 'plain',
            variant: 'with-skill',
            baselineTrialId: 't1',
            variantTrialId: 't2',
            verdict: 'win' as const,
            reasoning: 'cleaner',
            orders: {
              ab: { pick: 'B' as const, reasoning: 'cleaner' },
              ba: { pick: 'A' as const, reasoning: 'cleaner' },
            },
          },
        ],
        summary: [
          {
            agentId: 'fake',
            baseline: 'plain',
            variant: 'with-skill',
            wins: 1,
            losses: 0,
            ties: 0,
            inconsistent: 0,
            total: 1,
          },
        ],
      },
    ]
    const record = unfoldCases(read(raw))
    const cases = record.evals.filter((e) => e.family?.id === familyId)
    for (const c of cases.filter((x) => (x.family?.case ?? 0) >= 2)) c.answers = asked
    const [question] = evalOf(suiteResult(record), family)?.questions ?? []
    const [one] = asked
    assert.ok(question && one && question.mode === 'pairwise')
    assert.equal(question.question, one.question, 'the first case asked nothing')
    assert.equal(question.pairs.length, one.pairs.length * 2)
    assert.deepEqual(question.summary, [
      {
        agentId: 'fake',
        baseline: 'plain',
        variant: 'with-skill',
        wins: 2,
        losses: 0,
        ties: 0,
        inconsistent: 0,
        total: 2,
      },
    ])
  })
})

describe('messageLine', () => {
  test('keeps a one-line message', () => {
    assert.equal(messageLine('sandbox died'), 'sandbox died')
  })
  test('joins a first line ending in a colon with the next, without its log prefix', () => {
    assert.equal(
      messageLine('Building the image failed:\n    | E: Unable to locate package jqq\n    | more'),
      'Building the image failed: E: Unable to locate package jqq',
    )
  })
  test('skips lines with no letter or digit', () => {
    assert.equal(messageLine('\n  ---\n:\nDocker is not running\nrest'), 'Docker is not running')
  })
  test('keeps a lone colon-ended line when nothing follows', () => {
    assert.equal(messageLine('Docker failed:'), 'Docker failed:')
  })
})

describe('reeval run --json', () => {
  test('prints the suite result as the only stdout, and the progress on stderr', async () => {
    const p = await project('suite-json', {
      'reeval.config.ts': fakeConfig({ harness: `{ files: { 'hello.txt': 'hi\\n' } }` }),
      'evals/hello.eval.ts': `import assert from 'node:assert/strict'
import { defineEnvironment, defineEval } from 'reeval'
const plain = defineEnvironment('plain', {})
const bye = defineEnvironment('bye', { files: { 'bye.txt': 'bye' } })
export default defineEval({
  compare: { baseline: plain, variants: [bye] },
  async task(c) {
    console.log('a log line from the eval')
    process.stdout.write('a direct write\\n')
    await c.send('write hello.txt')
    assert.equal((await c.exec('test -f hello.txt')).exitCode, 0, 'hello.txt exists')
    assert.equal((await c.exec('test -f bye.txt')).exitCode, 0, 'has bye.txt')
    assert.equal((await c.exec('false')).exitCode, 0, 'fails after')
  },
})
`,
    })
    const r = await runCli(p.dir, ['run', '--json', '--ui', 'plain'])
    assert.equal(r.code, 1, r.stderr)
    const s = JSON.parse(r.stdout) as SuiteResult
    assert.match(r.stdout, /^\{/)
    assert.match(r.stderr, /◆ {2}Running/)
    assert.equal(s.outcome, 'fail')
    assert.deepEqual(s.tally, {
      errors: 0,
      evals: 1,
      passed: 0,
      failed: 1,
      reportOnly: 0,
      infraError: 0,
      canceled: 0,
      skipped: 0,
      failedGates: ['allPass'],
    })
    const e = s.files[0]?.evals[0]
    assert.equal(e?.across, 'change')
    assert.deepEqual(
      e?.cells?.map((c) => [c.environment, c.outcome]),
      [
        ['plain', 'fail'],
        ['bye', 'fail'],
      ],
    )
    const shown = await runCli(p.dir, ['show', '--json'])
    assert.equal(JSON.parse(shown.stdout).kind, 'reeval-run', 'reeval show --json is the record')
  })

  test('with --dry-run still prints the plan', async () => {
    const p = await project('suite-json-plan', {
      'reeval.config.ts': fakeConfig(),
      'evals/hello.eval.ts': `import { defineEval } from 'reeval'
export default defineEval({ async task(c) { await c.send('hi') } })
`,
    })
    const r = await runCli(p.dir, ['run', '--dry-run', '--json'])
    assert.equal(r.code, 0, r.stderr)
    const plan = JSON.parse(r.stdout)
    assert.equal(plan.totals.trials, 1)
    assert.equal(plan.evals.length, 1)
  })
})
