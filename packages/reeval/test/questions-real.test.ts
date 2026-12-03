// Questions on a real model, weekly (real.yml's `real agents (Cursor)` job, never on PRs):
// test/real-agents' `questions` suite, under reeval.analysis.config.ts, runs 4 real trials on
// Cursor and pi, and google/gemini-3.8-flash answers its eval-level questions using read-only
// tools. Checks structure only, never the model's wording, and never retries. Skipped unless
// REEVAL_TEST_REAL=1.
import assert from 'node:assert/strict'
import { cpSync, readFileSync } from 'node:fs'
import { mkdir, symlink } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import type { ShapeSchema } from '../scripts/schema/generate.ts'
import { fits, validate } from '../scripts/schema/validate.ts'
import { pkgRoot, readRun, runCli, tempDir } from './helpers.ts'
import { harnesses, reserveTrials } from './support/harnesses.ts'

const example = join(pkgRoot, 'test/real-agents')
const schema = (name: string) =>
  JSON.parse(readFileSync(join(pkgRoot, 'schema', `${name}.schema.json`), 'utf8')) as ShapeSchema

const skip =
  process.env.REEVAL_TEST_REAL === '1' ? false : 'set REEVAL_TEST_REAL=1 to run real agents'

test('test/real-agents --suite questions: pairwise and freeform questions run with tools', {
  skip,
  timeout: 1_800_000,
}, async (t) => {
  for (const id of ['cursor', 'pi'] as const) {
    const row = harnesses.find((r) => r.id === id)
    assert.ok(row)
    reserveTrials(row, 2, 'questions')
  }
  const dir = tempDir('questions-real')
  cpSync(example, dir, {
    recursive: true,
    filter: (src) => !/[/\\](node_modules|\.reeval)([/\\]|$)/.test(src.slice(example.length)),
  })
  await mkdir(join(dir, 'node_modules'))
  await symlink(pkgRoot, join(dir, 'node_modules/reeval'), 'dir')
  const env = {
    CURSOR_API_KEY: process.env.CURSOR_API_KEY,
    GOOGLE_GENERATIVE_AI_API_KEY: process.env.GOOGLE_GENERATIVE_AI_API_KEY,
  }
  const r = await runCli(
    dir,
    ['run', '--config', 'reeval.analysis.config.ts', '--suite', 'questions'],
    { env, timeoutMs: 1_500_000 },
  )
  // The checks decide the exit code; a question never makes it 2 or 3.
  assert.ok(r.code === 0 || r.code === 1, `reeval run exited ${r.code}\n${r.stdout}\n${r.stderr}`)
  const { run } = readRun(dir)
  assert.equal(run.summary.trials, 4, 'the suite runs 4 trials')
  assert.deepEqual(validate(schema('run-record'), run), [], 'the record fits its schema')

  const [e] = run.evals
  assert.ok(e)
  assert.equal(e.answers?.length, 2, 'one pairwise and one freeform answer')
  const [pairwise, freeform] = e.answers ?? []
  assert.ok(pairwise && pairwise.mode === 'pairwise')
  assert.ok(freeform && freeform.mode === 'freeform')
  t.diagnostic(`${e.trials.map((a) => `${a.id} ${a.outcome}`).join(', ')}`)
  const doc = schema('run-record')
  assert.ok(
    fits(doc, { $ref: '#/$defs/PairwiseQuestionAnswer' }, pairwise),
    'fits PairwiseQuestionAnswer',
  )
  assert.ok(
    fits(doc, { $ref: '#/$defs/FreeformQuestionAnswer' }, freeform),
    'fits FreeformQuestionAnswer',
  )
  assert.equal(pairwise.error, undefined, `pairwise failed: ${pairwise.error}`)
  assert.equal(freeform.error, undefined, `freeform failed: ${freeform.error}`)
  assert.equal(pairwise.model, 'google/gemini-3.8-flash')
  assert.equal(freeform.model, 'google/gemini-3.8-flash')
  assert.ok(pairwise.pairs.length > 0, 'at least one matched pair')
  assert.ok(freeform.answer.length > 0, 'freeform answer is non-empty')
})
