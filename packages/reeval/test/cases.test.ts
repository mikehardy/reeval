// An eval with `cases` is one entry in every record a reader sees: records from before it was
// (each case its own entry, beside `families`) fold into it when read, and a resume unfolds it
// back into the entries a run plans.
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { caseEntries, foldCases, unfoldCases } from '../src/history/cases.ts'
import type { RunRecord } from '../src/history/types.ts'
import { readableRecord } from '../src/view/record.ts'
import { suiteResult } from '../src/view/suite.ts'
import { fakeConfig, project, readRun, recordedRuns, runCli } from './helpers.ts'
import { corpusEntries } from './support/corpus.ts'

const baselineEntry = corpusEntries().find((e) => e.name === 'baseline')

test('baseline: unfoldCases(foldCases(r)) preserves folded entries', () => {
  const stored = baselineEntry?.runs[0]?.raw as unknown as RunRecord | undefined
  assert.ok(stored, 'baseline')
  const folded = foldCases(readableRecord(structuredClone(stored) as never))
  const back = unfoldCases(folded)
  assert.ok(back.evals.length >= stored.evals.length)
  assert.equal(foldCases(folded), folded)
})

describe('reeval diff of an eval with cases', () => {
  test('an ungated eval reads the same when a case flips; under allPass() it names the case', async () => {
    const evalOf = (gate: string) => `import assert from 'node:assert/strict'
import { allPass, defineEval } from 'reeval'
const bad = process.env.BAD ?? ''
export default defineEval({
  cases: [{ key: 'a' }, { key: 'b' }, { key: 'c' }, { key: 'd' }, { key: 'e' }],
  gate: ${gate},
  async task(c, { key: k }) {
    await c.send(k)
    assert.notEqual(k, bad, 'ok')
  },
})
`
    const p = await project('compare-rated-case', {
      'reeval.config.ts': fakeConfig(),
      'evals/reports.eval.ts': evalOf('false'),
      'evals/blocks.eval.ts': evalOf('allPass()'),
    })
    assert.equal((await runCli(p.dir, ['run', '--record'])).code, 0)
    const head = await runCli(p.dir, ['run', '--record'], { env: { BAD: 'e' } })
    assert.equal(head.code, 1, head.stdout + head.stderr)
    const [a, b] = recordedRuns(p.dir)
    const cmp = await runCli(p.dir, ['diff', a ?? '', b ?? ''])
    assert.equal(cmp.code, 0, cmp.stdout + cmp.stderr)
    assert.match(cmp.stdout, /^1 regressed · 1 same$/m)
    assert.match(cmp.stdout, /^regressed +blocks$/m, 'canary: the allPass() eval regressed')
    assert.match(cmp.stdout, /^ {2}regressed +e$/m, 'and its block names the case')
    assert.doesNotMatch(cmp.stdout, /^regressed +reports$/m)
  })
})

describe('reeval run prints an eval with cases', () => {
  test('the compact detail lists eight missed cases and counts the rest', async () => {
    const keys = Array.from({ length: 12 }, (_, i) => `q${i + 1}`)
    const p = await project('cases-compact-count', {
      'reeval.config.ts': fakeConfig(),
      'evals/e.eval.ts': `import assert from 'node:assert/strict'
import { defineEval } from 'reeval'
export default defineEval({
  cases: ${JSON.stringify(keys.map((key) => ({ key })))},
  trials: 2,
  async task(c, { key: k }) {
    await c.send(k)
    assert.equal(Number(k.slice(1)) > 10, true, 'ok')
  },
})
`,
    })
    const r = await runCli(p.dir, ['run', '--ui', 'plain'])
    assert.equal(r.code, 1, r.stdout + r.stderr)
    assert.match(r.stdout, /^ {5}#q4 · #2 +Fail +ok false !== true /m)
    assert.doesNotMatch(r.stdout, /#q5 /)
    assert.match(r.stdout, /^ {5}\+12 more failed · 4 passed \(-v\)$/m)
    assert.doesNotMatch(r.stdout, /#q1[12] /, 'a passing case has no row')
  })

  test('anyPass() over cases reads the cases that hit, as the record and reeval query judge it', async () => {
    const p = await project('cases-any-pass', {
      'reeval.config.ts': fakeConfig(),
      'evals/e.eval.ts': `import assert from 'node:assert/strict'
import { anyPass, defineEval } from 'reeval'
export default defineEval({
  cases: [{ key: 'a' }, { key: 'b' }, { key: 'c' }],
  trials: 2,
  gate: anyPass(),
  async task(c, { key: k }) {
    await c.send(k)
    assert.equal(k === 'a' || (k === 'b' && c.trial.n === 1), true, 'ok')
  },
})
`,
    })
    const r = await runCli(p.dir, ['run', '--ui', 'plain'])
    assert.equal(r.code, 1, r.stdout + r.stderr)
    assert.doesNotMatch(r.stdout, /trials at 100% \(pass@6\)/, 'canary: not pooled over the cases')
    assert.match(r.stdout, /^ {5}#c · #1 +Fail +ok false !== true /m)
    assert.match(r.stdout, /^ {5}#c · #2 +Fail +ok false !== true /m)
    const entry = readRun(p.dir).run.evals[0]
    assert.equal(entry?.outcome, 'fail')
    assert.ok(
      Math.abs((entry?.gates[0]?.actual ?? 0) - 2 / 3) < 1e-9,
      String(entry?.gates[0]?.actual),
    )
    const q = await runCli(p.dir, ['query', 'SELECT outcome, gates FROM evals', '--json'])
    assert.equal(q.code, 0, q.stdout + q.stderr)
    const [row] = JSON.parse(q.stdout)
    assert.equal(row.outcome, 'fail')
    assert.equal(row.gates, 'anyPass()')
  })

  test('-v on a compare over cases prints the paired lift once, not a difference per case', async () => {
    const p = await project('cases-paired-stats', {
      'reeval.config.ts': fakeConfig(),
      'evals/e.eval.ts': `import assert from 'node:assert/strict'
import { defineEnvironment, defineEval } from 'reeval'
const app = defineEnvironment('app', { env: { SKILL: '' } })
const skilled = app.extend('skilled', { env: { SKILL: 'yes' } })
export default defineEval({
  cases: [{ key: 'a' }, { key: 'b' }, { key: 'c' }, { key: 'd' }, { key: 'e' }, { key: 'f' }],
  compare: { baseline: app, variants: [skilled] },
  async task(c) {
    await c.send('go')
    assert.equal((await c.exec('printf %s "$SKILL"')).stdout, 'yes', 'skill')
  },
})
`,
    })
    const r = await runCli(p.dir, ['run', '--ui', 'plain', '-v'])
    assert.equal(r.code, 0, r.stdout + r.stderr)
    assert.equal(
      r.stdout.match(/paired over 6 cases, 95% interval [−+]\d+…[−+]\d+ points/g)?.length,
      1,
    )
    assert.doesNotMatch(r.stdout, /difference [−+]\d+ points/, 'no unpaired difference per case')
  })
})
