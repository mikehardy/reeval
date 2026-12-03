// `reeval query` over `.reeval/history.db`: a projection of the run records, so
// every check compares a query with what the records say.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, test } from 'node:test'
import { SKILL_DIRS } from '@reeval/agents/layouts'
import { nodeAtLeast, SQLITE_NODE } from '../src/history/db.ts'
import {
  type ClassContext,
  classifyCall,
  skillDirSkill,
  skillsUsed,
  skillUses,
} from '../src/history/tool-class.ts'
import { toolTarget } from '../src/history/tool-target.ts'
import type { RunRecord, TrialRecord } from '../src/history/types.ts'
import { statementCount, usesRunParameter } from '../src/query.ts'
import { toolCalls } from '../src/view/classify.ts'
import { harnessLabel, type TrajectoryLine } from '../src/view/model.ts'
import { baseEnv, fakeConfig, pkgRoot, project, readRun, runCli } from './helpers.ts'
import { fixture } from './support/fixture.ts'

type Row = Record<string, unknown>

async function query(dir: string, sql: string, env?: NodeJS.ProcessEnv): Promise<Row[]> {
  const r = await runCli(dir, ['query', sql, '--json'], env ? { env } : {})
  assert.equal(r.code, 0, r.stdout + r.stderr)
  return JSON.parse(r.stdout) as Row[]
}

const one = async (dir: string, sql: string) => (await query(dir, sql))[0] ?? {}

/**
 * Rewrites the run records in `folder` (every one, or `runId`'s) as an older reeval wrote them:
 * each trial with the labeled `expect` checks `checks` gives it, and each cell with their tallies.
 */
function withOlderChecks(
  folder: string,
  checks: (a: TrialRecord) => Array<[string, boolean]>,
  runId?: string,
) {
  if (!existsSync(folder)) return
  const names = readdirSync(folder).filter((n) => n.endsWith('.json'))
  for (const name of runId ? names.filter((n) => n === `${runId}.json`) : names) {
    const file = join(folder, name)
    const run = JSON.parse(readFileSync(file, 'utf8')) as RunRecord
    for (const e of run.evals) {
      for (const a of e.trials) {
        a.assertions = checks(a).map(([label, ok]) => ({
          label,
          labelled: true,
          matcher: 'toBe',
          status: ok ? 'pass' : 'fail',
          soft: true,
        }))
      }
      for (const cell of e.cells) {
        const mine = e.trials.filter((a) => a.cell === cell.key)
        const labels = [...new Set(mine.flatMap((a) => (a.assertions ?? []).map((x) => x.label)))]
        cell.checks = labels.map((label) => {
          const all = mine.flatMap((a) => (a.assertions ?? []).filter((x) => x.label === label))
          const pass = all.filter((x) => x.status === 'pass').length
          return { label, pass, fail: all.length - pass, error: 0, notRun: 0, notApplicable: 0 }
        })
      }
    }
    writeFileSync(file, `${JSON.stringify(run, null, 2)}\n`)
  }
}

const skill = (name: string) =>
  `---\nname: ${name}\ndescription: The ${name} skill. Use when testing.\n---\nBody.\n`

describe('reeval query', () => {
  test('the projection matches the record, and the views answer from it', async () => {
    const p = await project('query-basics', {
      'reeval.config.ts': fakeConfig({ harness: "{ withSkill: { files: { 'ok.txt': 'y' } } }" }),
      'skills/house-greeting/SKILL.md': skill('house-greeting'),
      'evals/envs.ts': `import { defineEnvironment } from 'reeval'
import { fakeSandbox } from 'reeval/sandbox'
export const sandbox = fakeSandbox()
export const plain = defineEnvironment('plain', { sandbox })
export const skilled = defineEnvironment('skilled', ({ skill }) => ({
  sandbox,
  skills: [skill.local('../skills/house-greeting')],
}))
`,
      'evals/greets.eval.ts': `import assert from 'node:assert/strict'
import { defineEval } from 'reeval'
import { plain, skilled } from './envs.ts'
export default defineEval({
  compare: { baseline: plain, variants: [skilled] },
  trials: 3,
  async task(c) {
    await c.send('go')
    assert.notEqual(await c.readFile('ok.txt'), null)
  },
})
`,
    })
    assert.equal((await runCli(p.dir)).code, 0)
    const { run } = readRun(p.dir)
    assert.equal(existsSync(join(p.dir, '.reeval/history.db')), false, 'reeval run leaves it alone')

    const counts = await one(
      p.dir,
      `SELECT (SELECT COUNT(*) FROM runs) AS runs, (SELECT COUNT(*) FROM evals) AS evals,
        (SELECT COUNT(*) FROM cells) AS cells, (SELECT COUNT(*) FROM trials) AS trials`,
    )
    assert.deepEqual(counts, { runs: 1, evals: 1, cells: 2, trials: 6 })
    assert.ok(existsSync(join(p.dir, '.reeval/history.db')), 'reeval query builds it in .reeval/')

    const variant = run.evals[0]?.cells.find((c) => c.role === 'variant')
    const [lift] = await query(p.dir, 'lift')
    assert.deepEqual(
      [lift?.run_id, lift?.variant, lift?.variant_pass, lift?.baseline_pass, lift?.points],
      [run.runId, 'skilled', 3, 0, variant?.lift?.points],
    )
    assert.deepEqual([lift?.lo, lift?.hi], [variant?.lift?.interval.lo, variant?.lift?.interval.hi])
    assert.deepEqual([lift?.variant_pass_rate, lift?.baseline_pass_rate], [1, 0])
    const cells = await query(p.dir, 'SELECT role, pass_rate FROM cells ORDER BY role')
    assert.deepEqual(cells, [
      { role: 'baseline', pass_rate: 0 },
      { role: 'variant', pass_rate: 1 },
    ])

    const failing = await query(p.dir, 'SELECT * FROM failing_trials')
    assert.equal(failing.length, 3, 'the baseline fails its three trials')
    assert.ok(failing.every((f) => f.cell_key === 'fake/plain/fake' && f.skill === null))

    const trend = await query(p.dir, 'eval_trend')
    assert.deepEqual(
      trend.map((t) => [t.eval_key, t.outcome, t.pass_rate, t.recorded]),
      [['greets', 'pass', 1, 0]],
    )

    const text = await runCli(p.dir, ['query', 'SELECT key, outcome FROM evals'])
    assert.equal(text.code, 0, text.stderr)
    assert.equal(text.stdout, 'key     outcome\ngreets  pass\n')
    assert.match(text.stderr, /history\.db: 1 runs/)
  })

  test('an eval with cases is one eval_trend row, its cases in cases', async () => {
    const p = await project('query-trend-verdict', {
      'reeval.config.ts': fakeConfig(),
      'evals/rated.eval.ts': `import assert from 'node:assert/strict'
import { defineEval } from 'reeval'
export default defineEval({
  cases: [{ key: 'a' }, { key: 'b' }, { key: 'c' }],
  gate: false,
  async task(_c, { key: k }) {
    assert.notEqual(k, 'c', 'not c')
  },
})
`,
      'evals/plain.eval.ts': `import { defineEval } from 'reeval'
export default defineEval({ async task() {} })
`,
    })
    const r = await runCli(p.dir, ['run'])
    assert.equal(r.code, 0, r.stdout + r.stderr)
    const trend = await query(p.dir, 'SELECT eval_key, outcome, cases FROM eval_trend')
    assert.deepEqual(trend.map((t) => [t.eval_key, t.outcome, t.cases]).sort(), [
      ['plain', 'pass', null],
      ['rated', 'fail', 3],
    ])
    const cases = await query(
      p.dir,
      'SELECT case_key, outcome, verdict FROM cases ORDER BY case_index',
    )
    assert.deepEqual(
      cases.map((c) => [c.case_key, c.outcome, c.verdict]),
      [
        ['a', 'pass', null],
        ['b', 'pass', null],
        ['c', 'fail', null],
      ],
    )
    const trials = await query(
      p.dir,
      'SELECT case_key FROM trials WHERE case_key IS NOT NULL ORDER BY case_key',
    )
    assert.deepEqual(
      trials.map((a) => a.case_key),
      ['a', 'b', 'c'],
    )
  })

  test('evals.declared names a declared skip, apart from an eval that ran', async () => {
    const p = await project('query-declared', {
      'reeval.config.ts': fakeConfig(),
      'evals/ran.eval.ts': `import { defineEval } from 'reeval'
export default defineEval({ async task() {} })
`,
      'evals/parked.eval.ts': `import { defineEval } from 'reeval'
export default defineEval({ skip: true, async task() {} })
`,
      'evals/shelved.eval.ts': `import { defineEval } from 'reeval'
export default defineEval({ skip: true, async task() {} })
`,
    })
    assert.equal((await runCli(p.dir)).code, 0)
    const rows = await query(p.dir, 'SELECT name, outcome, declared FROM evals ORDER BY name')
    assert.deepEqual(rows, [
      { name: 'parked', outcome: 'skipped', declared: 'skip' },
      { name: 'ran', outcome: 'pass', declared: null },
      { name: 'shelved', outcome: 'skipped', declared: 'skip' },
    ])
  })

  test('check_rates gives each labeled check’s pass rate per cell, on both environments of a compare, from an older record', async () => {
    const p = await project('query-check-rates', {
      'reeval.config.ts': fakeConfig({
        harness:
          "{ files: { 'ok.txt': 'y' }, withSkill: { files: { 'ok.txt': 'y', 'styled.txt': 'Ahoy' } } }",
      }),
      'skills/house/SKILL.md': skill('house'),
      'evals/greets.eval.ts': `import { defineEval } from 'reeval'
import { defineEnvironment } from 'reeval'
import { fakeSandbox } from 'reeval/sandbox'
const sandbox = fakeSandbox()
const plain = defineEnvironment('plain', { sandbox })
const styled = defineEnvironment('styled', ({ skill }) => ({
  sandbox,
  skills: [skill.local('../skills/house')],
}))
export default defineEval({
  compare: { baseline: plain, variants: [styled] },
  trials: 2,
  async task(c) {
    await c.send('go')
  },
})
`,
    })
    assert.equal((await runCli(p.dir)).code, 0)
    withOlderChecks(join(p.dir, '.reeval/runs'), (a) => [
      ['writes ok.txt', true],
      ['house style', a.cell === 'fake/styled/fake'],
    ])
    const { run } = readRun(p.dir)
    const cells = await query(p.dir, 'SELECT key, agent_id AS agent FROM cells ORDER BY key')
    const agentOf = (key: string) => cells.find((c) => c.key === key)?.agent
    assert.ok(agentOf('fake/plain/fake'))

    const rows = await query(p.dir, 'SELECT * FROM check_rates ORDER BY role, label')
    const row = (cell: string, environment: string, role: string, label: string) => ({
      run_id: run.runId,
      eval_key: 'greets',
      cell_key: cell,
      agent: agentOf(cell),
      environment,
      role,
      label,
    })
    assert.deepEqual(rows, [
      {
        ...row('fake/plain/fake', 'plain', 'baseline', 'house style'),
        ...{ pass: 0, fail: 2, error: 0, not_run: 0, rate: 0 },
      },
      {
        ...row('fake/plain/fake', 'plain', 'baseline', 'writes ok.txt'),
        ...{ pass: 2, fail: 0, error: 0, not_run: 0, rate: 1 },
      },
      {
        ...row('fake/styled/fake', 'styled', 'variant', 'house style'),
        ...{ pass: 2, fail: 0, error: 0, not_run: 0, rate: 1 },
      },
      {
        ...row('fake/styled/fake', 'styled', 'variant', 'writes ok.txt'),
        ...{ pass: 2, fail: 0, error: 0, not_run: 0, rate: 1 },
      },
    ])
  })

  test('check_streaks counts each check’s clean recorded runs on a branch, newest first, from older records', async () => {
    const p = await project('query-check-streaks', {
      '.gitignore': '.reeval/\nnode_modules/\nsandboxes/\n',
      'reeval.config.ts': fakeConfig(),
      'evals/steady.eval.ts': `import { defineEval } from 'reeval'
export default defineEval({
  trials: 2,
  async task(c) {
    await c.send('go')
  },
})
`,
    })
    const env = { ...baseEnv, GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@example.com' }
    const git = (...args: string[]) =>
      execFileSync('git', args, {
        cwd: p.dir,
        env: { ...env, GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@example.com' },
      })
    git('init', '-q', '-b', 'main')
    git('add', '-A')
    git('commit', '-q', '-m', 'init')
    const recordOlder = async (flips: boolean) => {
      assert.equal((await runCli(p.dir, ['run', '--record'])).code, 0)
      const { runId } = readRun(p.dir).run
      for (const folder of ['.reeval/runs', 'evals/.history']) {
        const checks = (): Array<[string, boolean]> => [
          ['always one', true],
          ['flips', flips],
        ]
        withOlderChecks(join(p.dir, folder), checks, runId)
      }
      return runId
    }
    const broke = await recordOlder(false)
    await recordOlder(true)
    const newest = await recordOlder(true)
    assert.equal((await runCli(p.dir, ['run'])).code, 0, 'a scratch run is not counted')
    const rows = await query(
      p.dir,
      'SELECT label, branch, runs, fails, streak_runs, streak_trials, last_run, ended_by FROM check_streaks ORDER BY label',
    )
    assert.deepEqual(rows, [
      {
        label: 'always one',
        branch: 'main',
        ...{
          runs: 3,
          fails: 0,
          streak_runs: 3,
          streak_trials: 6,
          last_run: newest,
          ended_by: null,
        },
      },
      {
        label: 'flips',
        branch: 'main',
        ...{
          runs: 3,
          fails: 2,
          streak_runs: 2,
          streak_trials: 4,
          last_run: newest,
          ended_by: broke,
        },
      },
    ])
  })

  test('reasoning effort, requested and served, is its own column; the effort view is the metric', async () => {
    const p = await project('query-reasoning-effort', {
      'reeval.config.ts': fakeConfig({
        harness: "{ id: 'fake', effort: 'high', servedModel: 'fake-1[effort=medium]' }",
      }),
      'evals/a.eval.ts': `import { defineEval } from 'reeval'\nexport default defineEval({ async task(c) { await c.send('x') } })\n`,
    })
    assert.equal((await runCli(p.dir)).code, 0)
    assert.deepEqual(await one(p.dir, 'SELECT agent_model AS model, reasoning_effort FROM cells'), {
      model: null,
      reasoning_effort: 'high',
    })
    assert.deepEqual(
      await one(
        p.dir,
        'SELECT served_model, reasoning_effort, served_reasoning_effort FROM trials',
      ),
      {
        served_model: 'fake-1[effort=medium]',
        reasoning_effort: 'high',
        served_reasoning_effort: 'medium',
      },
    )
    const [effort] = await query(p.dir, 'effort')
    assert.equal(effort?.n, 1)
    assert.equal('reasoning_effort' in (effort ?? {}), false)
    const { run } = readRun(p.dir)
    assert.equal(
      harnessLabel(run.stack.harnesses[0] as (typeof run.stack.harnesses)[number]),
      'fake (reasoning effort high, served fake-1[effort=medium], served reasoning effort medium)',
    )
  })

  test('with no statement it lists the views, tables and examples; --schema lists columns', async () => {
    const p = await project('query-schema', { 'reeval.config.ts': fakeConfig() })
    const r = await runCli(p.dir, ['query'])
    assert.equal(r.code, 0, r.stderr)
    for (const view of [
      'lift',
      'flaky_cells',
      'drift',
      'failing_trials',
      'eval_trend',
      'verdict_flips',
    ]) {
      assert.match(r.stdout, new RegExp(`^  ${view}\\(`, 'm'))
    }
    assert.match(r.stdout, /^Examples:\n {2}reeval query lift$/m)
    const schema = await runCli(p.dir, ['query', '--schema', '--json'])
    const objects = JSON.parse(schema.stdout) as Array<{ name: string; columns: string[] }>
    assert.ok(objects.find((o) => o.name === 'cells')?.columns.includes('environment_digest'))
  })

  test('it syncs incrementally; a recorded run wins over its scratch copy; deleted runs drop', async () => {
    const p = await project('query-sync', {
      'reeval.config.ts': fakeConfig(),
      'evals/a.eval.ts': `import { defineEval } from 'reeval'\nexport default defineEval({ async task(c) { await c.send('x') } })\n`,
    })
    const git = (...args: string[]) =>
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
        cwd: p.dir,
        env: baseEnv,
      })
    git('init', '-q', '-b', 'main')
    await writeFile(join(p.dir, '.gitignore'), '.reeval/\nnode_modules/\nsandboxes/\n')
    git('add', '-A')
    git('commit', '-q', '-m', 'init')
    assert.equal((await runCli(p.dir)).code, 0)
    const first = readRun(p.dir).run.runId
    const q1 = await runCli(p.dir, ['query', 'SELECT 1'])
    assert.match(q1.stderr, /history\.db: 1 runs, rebuilt, 1 read/)
    assert.equal((await runCli(p.dir)).code, 0)
    const q2 = await runCli(p.dir, ['query', 'SELECT 1'])
    assert.match(q2.stderr, /history\.db: 2 runs, 1 read$/m, 'only the new run is read')

    assert.equal((await runCli(p.dir, ['record', first])).code, 0)
    const runs = await query(p.dir, 'SELECT run_id, recorded FROM runs ORDER BY run_id')
    assert.deepEqual(
      runs.map((r) => r.recorded),
      [1, 0],
      'the recorded copy replaces the scratch one',
    )
    rmSync(join(p.dir, '.reeval/runs', `${readRun(p.dir).run.runId}.json`))
    assert.equal((await one(p.dir, 'SELECT COUNT(*) AS n FROM runs')).n, 1)
    assert.equal((await one(p.dir, 'SELECT COUNT(*) AS n FROM trials')).n, 1)
  })

  test('a database from another version, or --rebuild, is rebuilt from the records', async () => {
    const p = await project('query-rebuild', {
      'reeval.config.ts': fakeConfig(),
      'evals/a.eval.ts': `import { defineEval } from 'reeval'\nexport default defineEval({ async task(c) { await c.send('x') } })\n`,
    })
    assert.equal((await runCli(p.dir)).code, 0)
    await query(p.dir, 'SELECT 1')
    const db = new DatabaseSync(join(p.dir, '.reeval/history.db'))
    db.exec("UPDATE meta SET value = '0' WHERE key = 'version'; DELETE FROM trials")
    db.close()
    const r = await runCli(p.dir, ['query', 'SELECT COUNT(*) AS n FROM trials', '--json'])
    assert.match(r.stderr, /rebuilt, 1 read/)
    assert.deepEqual(JSON.parse(r.stdout), [{ n: 1 }])
    const again = await runCli(p.dir, ['query', 'SELECT 1', '--rebuild'])
    assert.match(again.stderr, /rebuilt, 1 read/)
  })

  test('processes building the database at once each see every run once', async () => {
    const p = await project('query-parallel-sync', {
      'reeval.config.ts': fakeConfig(),
      'evals/a.eval.ts': `import { defineEval } from 'reeval'\nexport default defineEval({ async task(c) { await c.send('x') } })\n`,
    })
    for (let i = 0; i < 3; i++) assert.equal((await runCli(p.dir)).code, 0)
    for (let round = 0; round < 3; round++) {
      rmSync(join(p.dir, '.reeval/history.db'), { force: true })
      const all = await Promise.all(
        Array.from({ length: 8 }, () =>
          runCli(p.dir, ['query', 'SELECT COUNT(*) AS n FROM runs', '--json']),
        ),
      )
      for (const r of all) {
        assert.equal(r.code, 0, r.stderr)
        assert.deepEqual(JSON.parse(r.stdout), [{ n: 3 }])
      }
    }
  })

  test('a sync waits for another process that holds the database longer than 5s', async () => {
    const p = await project('query-held-sync', {
      'reeval.config.ts': fakeConfig(),
      'evals/a.eval.ts': `import { defineEval } from 'reeval'\nexport default defineEval({ async task(c) { await c.send('x') } })\n`,
    })
    assert.equal((await runCli(p.dir)).code, 0)
    await query(p.dir, 'SELECT 1')
    assert.equal((await runCli(p.dir)).code, 0)
    const holder = new DatabaseSync(join(p.dir, '.reeval/history.db'))
    // The waiting CLI holds a shared lock of its own, which COMMIT has to wait out on Windows.
    holder.exec('PRAGMA busy_timeout = 10000')
    holder.exec('BEGIN IMMEDIATE')
    let held = true
    let commitError: unknown
    const commit = () => {
      if (!held) return
      held = false
      try {
        holder.exec('COMMIT')
      } catch (err) {
        commitError = err
      }
    }
    const started = Date.now()
    const release = setTimeout(commit, 7000)
    try {
      const r = await runCli(p.dir, ['query', 'SELECT COUNT(*) AS n FROM runs', '--json'])
      assert.equal(r.code, 0, r.stderr)
      assert.deepEqual(JSON.parse(r.stdout), [{ n: 2 }])
      assert.ok(Date.now() - started >= 7000, 'it waited for the lock')
      assert.equal(commitError, undefined)
    } finally {
      clearTimeout(release)
      commit()
      holder.close()
    }
  })

  test('SQL that starts with a -- comment is the statement, with flags before, after or --', async () => {
    const p = await project('query-dash-comment', {
      'reeval.config.ts': fakeConfig(),
      'evals/a.eval.ts': `import { defineEval } from 'reeval'\nexport default defineEval({ async task(c) { await c.send('x') } })\n`,
    })
    assert.equal((await runCli(p.dir)).code, 0)
    const sql = '-- trials per run\nSELECT COUNT(*) AS n FROM trials'
    for (const argv of [
      ['query', sql, '--json'],
      ['query', '--json', sql],
      ['query', '--json', '--', sql],
      ['query', '-- one line comment\n-- and another\nSELECT 1 AS n', '--json'],
    ]) {
      const r = await runCli(p.dir, argv)
      assert.equal(r.code, 0, `${JSON.stringify(argv)}: ${r.stderr}`)
      assert.deepEqual(JSON.parse(r.stdout), [{ n: 1 }], JSON.stringify(argv))
    }
    const rebuilt = await runCli(p.dir, ['query', sql, '--rebuild', '--json'])
    assert.equal(rebuilt.code, 0, rebuilt.stderr)
    assert.match(rebuilt.stderr, /rebuilt, 1 read/)
  })

  test('it is read-only and runs one statement; mistakes exit 2 with a fix', async () => {
    const p = await project('query-readonly', {
      'reeval.config.ts': fakeConfig(),
      'evals/a.eval.ts': `import { defineEval } from 'reeval'\nexport default defineEval({ async task(c) { await c.send('x') } })\n`,
    })
    assert.equal((await runCli(p.dir)).code, 0)
    const cases: Array<[string, RegExp]> = [
      [
        'DELETE FROM runs',
        /reeval query is read-only: \.reeval\/history\.db is a projection of the run records/,
      ],
      ['PRAGMA query_only = OFF; DELETE FROM runs', /reeval query runs one statement at a time/],
      ['SELEC 1', /reeval query: near "SELEC": syntax error/],
      [
        'nope',
        /no view or table named "nope"\. Views: case_lift, check_discrimination, check_rates, check_streaks, context_use, contrasts, drift, effort, eval_answers, eval_trend, factor_effects, failing_trials, .*, pairwise_results, question_pairs, .*, trial_resources, trial_values, verdict_flips\. Tables: artifacts, assertions, case_checks, case_rates, cases, cell_checks, cells, .*, eval_answers_m, .*, pairwise_results_m, question_pairs_m, .*, trial_context, trial_values_m, trials\./,
      ],
    ]
    for (const [sql, message] of cases) {
      const r = await runCli(p.dir, ['query', sql])
      assert.equal(r.code, 2, `${sql}\n${r.stdout}${r.stderr}`)
      assert.match(r.stderr, message)
    }
    assert.equal((await one(p.dir, 'SELECT COUNT(*) AS n FROM runs')).n, 1, 'nothing was deleted')
  })

  test('--run binds :run to a run id or the last run; a view filters on run_id', async () => {
    const p = await project('query-run', {
      'reeval.config.ts': fakeConfig(),
      'evals/a.eval.ts': `import { defineEval } from 'reeval'\nexport default defineEval({ async task(c) { await c.send('x') } })\n`,
    })
    assert.equal((await runCli(p.dir)).code, 0)
    const first = readRun(p.dir).run.runId
    assert.equal((await runCli(p.dir)).code, 0)
    const last = readRun(p.dir).run.runId
    assert.notEqual(first, last)
    const rows = async (args: string[]) => {
      const r = await runCli(p.dir, ['query', ...args, '--json'])
      assert.equal(r.code, 0, r.stdout + r.stderr)
      return JSON.parse(r.stdout) as Row[]
    }
    const byRun = 'SELECT run_id FROM runs WHERE run_id = :run'
    assert.deepEqual(await rows([byRun, '--run', 'last']), [{ run_id: last }])
    assert.deepEqual(await rows([byRun, '--run', first]), [{ run_id: first }])
    assert.deepEqual(await rows(['SELECT $run AS id', '--run', 'last']), [{ id: last }])
    assert.deepEqual(
      (await rows(['eval_trend', '--run', first])).map((r) => r.run_id),
      [first],
      'a bare view name with --run keeps that run’s rows',
    )
    assert.equal((await rows(['eval_trend'])).length, 2, 'without --run, every run')
    assert.deepEqual(
      await rows(["SELECT ':run' AS s"]),
      [{ s: ':run' }],
      'a string, not a parameter',
    )

    const cases: Array<[string[], RegExp]> = [
      [[byRun], /uses :run but no --run was given: pass --run <id\|last>/],
      [['SELECT 1', '--run', 'last'], /--run binds :run, which the statement doesn't use/],
      [[byRun, '--run', 'nope'], /--run nope: no run "nope" in \.reeval\/history\.db/],
      [['flaky_cells', '--run', 'last'], /flaky_cells has no run_id column/],
    ]
    for (const [args, message] of cases) {
      const r = await runCli(p.dir, ['query', ...args])
      assert.equal(r.code, 2, `${args.join(' ')}\n${r.stdout}${r.stderr}`)
      assert.match(r.stderr, message)
    }
  })

  test('the text table prints sqlite_schema.sql in full; other long text is clipped', async () => {
    const p = await project('query-sql-column', { 'reeval.config.ts': fakeConfig() })
    const r = await runCli(p.dir, [
      'query',
      "SELECT name, sql FROM sqlite_master WHERE name = 'runs'",
    ])
    assert.equal(r.code, 0, r.stderr)
    assert.doesNotMatch(r.stdout, /…/)
    assert.match(r.stdout, /CREATE TABLE runs \([\s\S]*oracle INTEGER NOT NULL DEFAULT 0\n\)/)
    const long = await runCli(p.dir, ['query', `SELECT '${'x'.repeat(80)}' AS other`])
    assert.match(long.stdout, /x…$/m)
  })

  test('skill_reads counts a dedicated skill load, not only a path under skills/', async () => {
    const p = await project('query-skill-reads', {
      'reeval.config.ts': fakeConfig({
        harness:
          "{ tools: [{ tool: 'skill', input: { id: 'house-greeting' }, output: 'loaded' }] }",
      }),
      'skills/house-greeting/SKILL.md': skill('house-greeting'),
      'evals/loads.eval.ts': `import { defineEval } from 'reeval'
import { defineEnvironment } from 'reeval'
import { fakeSandbox } from 'reeval/sandbox'
const skilled = defineEnvironment('skilled', ({ skill }) => ({
  sandbox: fakeSandbox(),
  skills: [skill.local('../skills/house-greeting')],
}))
export default defineEval({
  environment: skilled,
  async task(c) {
    await c.send('go')
  },
})
`,
    })
    assert.equal((await runCli(p.dir)).code, 0)
    const rows = await query(
      p.dir,
      'SELECT skill, reads, read_line IS NOT NULL AS opened FROM skill_reads',
    )
    assert.deepEqual(rows, [{ skill: 'house-greeting', reads: 1, opened: 1 }])

    // Recorded with history.artifacts' default, the passing trial keeps no trajectory: its
    // reads are unknown, so it has no row rather than a row saying it never read the skill.
    assert.equal((await runCli(p.dir, ['record'])).code, 0)
    assert.deepEqual(await query(p.dir, 'SELECT skill FROM skill_reads'), [])
  })

  const unplacedProject = async (name: string, tools: unknown[], files = {}) => {
    const p = await project(name, {
      'reeval.config.ts': fakeConfig({
        harness: `{ tools: ${JSON.stringify(tools)}, files: ${JSON.stringify(files)} }`,
      }),
      'evals/baseline.eval.ts': `import { defineEval } from 'reeval'
import { defineEnvironment } from 'reeval'
import { fakeSandbox } from 'reeval/sandbox'
const bare = defineEnvironment('bare', { sandbox: fakeSandbox() })
export default defineEval({
  environment: bare,
  async task(c) {
    await c.send('go')
  },
})
`,
    })
    assert.equal((await runCli(p.dir)).code, 0)
    return query(p.dir, 'SELECT skill, source, reads FROM skill_reads ORDER BY skill')
  }
  const shell = (command: string) => ({ tool: 'shell', input: { command }, output: '' })
  const read = (path: string) => ({ tool: 'read', input: { path }, output: '' })
  const installed = read('.cursor/skills/installed/SKILL.md')

  test('writing a SKILL.md is not using the skill, and the skill the agent wrote is not found', async () => {
    const rows = await unplacedProject(
      'query-skill-writes',
      [
        shell('mkdir -p .agents/skills/mine && printf x > .agents/skills/mine/SKILL.md'),
        shell("cat > .claude/skills/heredoc/SKILL.md <<'EOF'\n# heredoc\nEOF"),
        shell('echo x | tee .claude/skills/teed/SKILL.md'),
        shell('rm -rf .claude/skills/gone/SKILL.md'),
        shell("sed -i 's/a/b/' .claude/skills/sedded/SKILL.md"),
        { tool: 'Write', input: { file_path: '.claude/skills/written/SKILL.md' }, output: '' },
        read('.agents/skills/mine/SKILL.md'),
        read('.agents/skills/created/SKILL.md'),
        installed,
      ],
      { '.agents/skills/created/SKILL.md': '# created\n' },
    )
    assert.deepEqual(
      rows,
      [{ skill: 'installed', source: 'skill-dir', reads: 1 }],
      'only the skill a setup step installed and the agent read counts (canary: it does)',
    )
  })

  test("an agent CLI's built-in skills are not skill use, in a baseline cell or any other", async () => {
    const rows = await unplacedProject('query-skill-builtin', [
      read('/root/.gemini/antigravity-cli/builtin/skills/agy-customizations/SKILL.md'),
      shell('cat ~/.gemini/antigravity-cli/builtin/skills/agy-customizations/SKILL.md'),
      installed,
    ])
    assert.deepEqual(
      rows,
      [{ skill: 'installed', source: 'skill-dir', reads: 1 }],
      'the built-in skill has no row; the installed one does (canary)',
    )
  })

  test('a shell word with an unbalanced [ is read literally, not as a regex', async () => {
    const commands = ['echo [foo', 'node -e "a[0"', 'cat {a[0,b}', 'ls {*,b[}']
    const tools = commands.map((command) => ({ tool: 'shell', input: { command }, output: '' }))
    const p = await project('query-unbalanced-bracket', {
      'reeval.config.ts': fakeConfig({ harness: `{ tools: ${JSON.stringify(tools)} }` }),
      'skills/house-greeting/SKILL.md': skill('house-greeting'),
      'evals/brackets.eval.ts': `import { defineEval } from 'reeval'
import { defineEnvironment } from 'reeval'
import { fakeSandbox } from 'reeval/sandbox'
const skilled = defineEnvironment('skilled', ({ skill }) => ({
  sandbox: fakeSandbox(),
  skills: [skill.local('../skills/house-greeting')],
}))
export default defineEval({
  environment: skilled,
  async task(c) {
    await c.send('go')
  },
})
`,
    })
    assert.equal((await runCli(p.dir)).code, 0)
    const rows = await query(p.dir, 'SELECT target, class FROM tool_calls ORDER BY line')
    assert.deepEqual(
      rows,
      commands.map((target) => ({ target, class: 'workspace' })),
    )
    assert.equal((await query(p.dir, 'effort')).length, 1)
  })

  test('effort’s per-class call medians count a trial with no tool calls as 0', async () => {
    const p = await project('query-effort-zero-calls', {
      'reeval.config.ts': fakeConfig({ harness: "{ script: [[], [{ exec: 'true' }]] }" }),
      'evals/started.ts': 'export const started = { once: 0, turnless: 0 }\n',
      'evals/once.eval.ts': `import { defineEval } from 'reeval'
import { started } from './started.ts'
export default defineEval({
  trials: 3,
  async task(c) {
    await c.send('go')
    if (++started.once === 1) await c.send('again')
  },
})
`,
      'evals/never.eval.ts': `import { defineEval } from 'reeval'
export default defineEval({
  trials: 3,
  async task(c) {
    await c.send('go')
  },
})
`,
      'evals/turnless.eval.ts': `import { defineEval } from 'reeval'
import { started } from './started.ts'
export default defineEval({
  trials: 3,
  async task(c) {
    if (++started.turnless > 1) return
    await c.send('go')
    await c.send('again')
  },
})
`,
    })
    assert.equal((await runCli(p.dir)).code, 0)
    const name = (r: Row) => String(r.eval_key)
    const calls = await query(
      p.dir,
      `SELECT a.eval_key, a.turns, COUNT(t.line) AS n FROM trials a LEFT JOIN tool_calls t
        ON t.run_id = a.run_id AND t.trial_key = a.key GROUP BY a.key ORDER BY a.eval_key, n, a.turns`,
    )
    assert.deepEqual(
      calls.map((r) => `${name(r)} ${r.turns} turns ${r.n} calls`),
      [
        'never 1 turns 0 calls',
        'never 1 turns 0 calls',
        'never 1 turns 0 calls',
        'once 1 turns 0 calls',
        'once 1 turns 0 calls',
        'once 2 turns 1 calls',
        'turnless 0 turns 0 calls',
        'turnless 0 turns 0 calls',
        'turnless 2 turns 1 calls',
      ],
    )
    const effort = await query(
      p.dir,
      'SELECT eval_key, n, tools_median, workspace_calls_median, verify_calls_median FROM effort ORDER BY eval_key',
    )
    assert.deepEqual(
      effort.map(
        (r) =>
          `${name(r)} n=${r.n} ${r.tools_median} ${r.workspace_calls_median} ${r.verify_calls_median}`,
      ),
      ['never n=3 0 0 0', 'once n=3 0 0 0', 'turnless n=3 0 0 0'],
    )
  })

  test('subagents lists each subagent with its own tokens and activity, from the record', async () => {
    const p = await project('query-subagents', {
      'reeval.config.ts': fakeConfig({
        harness: `{ subagents: [
          { prompt: 'write add.js', agent: 'general-purpose', files: { 'add.js': 'a' }, usage: { input: 40, output: 4 } },
          { prompt: 'write mul.js', files: { 'mul.js': 'm' }, events: 'none' },
        ] }`,
      }),
      'evals/delegates.eval.ts': `import { defineEval } from 'reeval'
export default defineEval({
  async task(c) {
    await c.send('go')
  },
})
`,
    })
    assert.equal((await runCli(p.dir)).code, 0)
    const rows = await query(
      p.dir,
      'SELECT n, turn, agent, status, events, tool_calls, file_edits, input_tokens, output_tokens FROM subagents ORDER BY n',
    )
    assert.deepEqual(rows, [
      {
        n: 1,
        turn: 0,
        agent: 'general-purpose',
        status: 'completed',
        events: 'streamed',
        tool_calls: 1,
        file_edits: 1,
        input_tokens: 40,
        output_tokens: 4,
      },
      {
        n: 2,
        turn: 0,
        agent: null,
        status: 'completed',
        events: 'none',
        tool_calls: null,
        file_edits: null,
        input_tokens: null,
        output_tokens: null,
      },
    ])
    const calls = await query(p.dir, 'SELECT tool, subagent FROM tool_calls ORDER BY line')
    const ids = (await query(p.dir, 'SELECT id FROM subagents ORDER BY n')).map((r) => r.id)
    assert.deepEqual(
      calls.map((c) => c.subagent),
      calls.map(() => null),
      'the spawn calls are the agent’s own; a fake subagent makes only file edits',
    )
    assert.equal(calls.length, ids.length)
    const context = await runCli(p.dir, ['explain', '--context'])
    assert.equal(context.code, 0, context.stderr)
    const digest = JSON.parse(/```json\n([\s\S]*?)\n```/.exec(context.stdout)?.[1] ?? '{}')
    assert.deepEqual(
      Object.values(digest.trials as Record<string, Row>).map((a) => a.subagents),
      [2],
      'the explain digest counts them',
    )
  })

  test('effort’s per-class call medians leave out a trial with calls but no trajectory file', async () => {
    const p = await project('query-effort-missing-trajectory', {
      'reeval.config.ts': fakeConfig({ harness: "{ script: [[{ exec: 'true' }]] }" }),
      'evals/calls.eval.ts': `import { defineEval } from 'reeval'
export default defineEval({
  trials: 3,
  async task(c) {
    await c.send('go')
  },
})
`,
    })
    assert.equal((await runCli(p.dir)).code, 0)
    const { run, dir } = readRun(p.dir)
    const trials = run.evals[0]?.trials ?? []
    assert.deepEqual(
      trials.map((a) => a.activity.tools),
      [1, 1, 1],
    )
    for (const a of trials.slice(1)) {
      rmSync(join(dir, ...(a.finalState.files.trajectory?.path ?? '').split('/')))
    }
    assert.deepEqual(
      await query(
        p.dir,
        'SELECT n, tools_median, workspace_calls_median, llm_calls_median FROM effort',
      ),
      [{ n: 3, tools_median: 1, workspace_calls_median: 1, llm_calls_median: null }],
    )
    // The fake harness reports no model calls and no steps: unknown, not 0.
    assert.deepEqual(await query(p.dir, 'SELECT DISTINCT llm_calls FROM trials'), [
      { llm_calls: null },
    ])
  })

  test("factor_effects pools a variant across one run's evals, however the evals changed between runs", async () => {
    const evalBody = (prompt: string, id: string) => `import assert from 'node:assert/strict'
import { defineEval } from 'reeval'
import { plain, skilled } from './pool-envs.ts'
export default defineEval({
  compare: { baseline: plain, variants: [skilled] },
  trials: 2,
  async task(c) {
    await c.send('${prompt}')
    assert.notEqual(await c.readFile('ok.txt'), null)
  },
})
`
    const p = await project('query-pooled-per-run', {
      'reeval.config.ts': fakeConfig({ harness: "{ withSkill: { files: { 'ok.txt': 'y' } } }" }),
      'skills/s/SKILL.md': skill('s'),
      'evals/pool-envs.ts': `import { defineEnvironment } from 'reeval'
import { fakeSandbox } from 'reeval/sandbox'
export const sandbox = fakeSandbox()
export const plain = defineEnvironment('plain', { sandbox })
export const skilled = defineEnvironment('skilled', ({ skill }) => ({
  sandbox,
  skills: [skill.local('../skills/s')],
}))
`,
      'evals/one.eval.ts': evalBody('go', 'one'),
      'evals/two.eval.ts': evalBody('go', 'two'),
    })
    const sql = `SELECT run_id, strata, runs, variant_pass, variant_counted, baseline_pass, baseline_counted
      FROM factor_effects WHERE tier = 'pooled' AND eval_key IS NULL ORDER BY run_id`
    assert.equal((await runCli(p.dir)).code, 0)
    const first = readRun(p.dir).run.runId
    const row = (run: string | null) => ({
      run_id: run,
      strata: 2,
      runs: run ? 1 : null,
      variant_pass: 4,
      variant_counted: 4,
      baseline_pass: 0,
      baseline_counted: 4,
    })
    assert.deepEqual(await query(p.dir, sql), [row(first)], 'one run: its own row, once')

    await writeFile(join(p.dir, 'evals/one.eval.ts'), evalBody('go on', 'one'))
    await writeFile(join(p.dir, 'evals/two.eval.ts'), evalBody('go on', 'two'))
    assert.equal((await runCli(p.dir)).code, 0)
    const second = readRun(p.dir).run.runId
    assert.deepEqual(
      await query(p.dir, sql),
      [row(first), row(second)],
      'the evals changed, so nothing pools over runs, but each run pools its evals',
    )
  })

  test('views read from trajectories say how many trials the recorded artifacts left out', async () => {
    const p = await project('query-trajectory-coverage', {
      'reeval.config.ts': fakeConfig({
        harness: `{ script: [[{ exec: 'if test -f ~/.agents/skills/s/SKILL.md; then echo y > ok.txt; fi' }]] }`,
      }),
      'skills/s/SKILL.md': skill('s'),
      'evals/writes.eval.ts': `import assert from 'node:assert/strict'
import { defineEval } from 'reeval'
import { plain, skilled } from './pool-envs.ts'
export default defineEval({
  compare: { baseline: plain, variants: [skilled] },
  trials: 2,
  async task(c) {
    await c.send('go')
    assert.notEqual(await c.readFile('ok.txt'), null)
  },
})
`,
      'evals/pool-envs.ts': `import { defineEnvironment } from 'reeval'
import { fakeSandbox } from 'reeval/sandbox'
export const sandbox = fakeSandbox()
export const plain = defineEnvironment('plain', { sandbox })
export const skilled = defineEnvironment('skilled', ({ skill }) => ({
  sandbox,
  skills: [skill.local('../skills/s')],
}))
`,
    })
    const ran = await runCli(p.dir, ['run'])
    assert.equal(ran.code, 0, ran.stdout + ran.stderr)
    const scratch = await runCli(p.dir, ['query', 'tool_calls'])
    assert.doesNotMatch(scratch.stderr, /note:/, 'a scratch run keeps every trajectory')

    assert.equal((await runCli(p.dir, ['record', 'latest'])).code, 0)
    const recorded = await runCli(p.dir, [
      'query',
      'SELECT * FROM tool_calls JOIN skill_uses USING (run_id)',
    ])
    assert.equal(recorded.code, 0, recorded.stderr)
    assert.match(
      recorded.stderr,
      /note: tool_calls, skill_uses cover 2 of the 4 trials that made tool calls; .* history\.artifacts: 'all'/,
    )
    const run = await runCli(p.dir, ['query', 'SELECT * FROM trials', '--json'])
    assert.doesNotMatch(run.stderr, /note:/, 'a view not read from trajectories has no note')

    assert.equal((await runCli(p.dir, ['run'])).code, 0)
    const whole = await runCli(p.dir, ['query', 'tool_calls', '--run', readRun(p.dir).run.runId])
    assert.equal(whole.code, 0, whole.stderr)
    assert.doesNotMatch(whole.stderr, /note:/, '--run counts only the run it names')
    assert.match((await runCli(p.dir, ['query', 'tool_calls'])).stderr, /covers 6 of the 8/)
  })

  test('failing trials join skills by environment digest, not name', async () => {
    const p = await project('query-joins', {
      'reeval.config.ts': fakeConfig(),
      'skills/alpha/SKILL.md': skill('alpha'),
      'skills/beta/SKILL.md': skill('beta'),
      'evals/with-alpha.eval.ts': `import { defineEval } from 'reeval'
import { defineEnvironment } from 'reeval'
import { fakeSandbox } from 'reeval/sandbox'
const a = defineEnvironment('tools', ({ skill }) => ({
  sandbox: fakeSandbox(),
  skills: [skill.local('../skills/alpha')],
}))
export default defineEval({
  environment: a,
  async task(c) {
    await c.send('x')
    throw new Error('no')
  },
})
`,
      'evals/with-beta.eval.ts': `import { defineEval } from 'reeval'
import { defineEnvironment } from 'reeval'
import { fakeSandbox } from 'reeval/sandbox'
const b = defineEnvironment('tools', ({ skill }) => ({
  sandbox: fakeSandbox(),
  skills: [skill.local('../skills/beta')],
}))
export default defineEval({
  environment: b,
  async task(c) {
    await c.send('x')
    throw new Error('no')
  },
})
`,
    })
    assert.equal((await runCli(p.dir)).code, 1)
    const rows = await query(p.dir, 'SELECT eval_key, skill FROM failing_trials ORDER BY eval_key')
    assert.deepEqual(
      rows.map((r) => r.skill),
      ['alpha', 'beta'],
    )
    // Twin: joining by the environment's name, as the record's names alone allow, mixes them up.
    const byName = await query(
      p.dir,
      `SELECT a.eval_key, s.name FROM trials a
       JOIN cells c ON c.run_id = a.run_id AND c.eval_key = a.eval_key AND c.key = a.cell_key
       JOIN environments e ON e.run_id = c.run_id AND e.name = c.environment
       JOIN env_skills s ON s.run_id = e.run_id AND s.digest = e.digest`,
    )
    assert.equal(byName.length, 4, 'each trial matches both environments named tools')
  })

  test('two environments with the same contents keep a row each and count skills once', async () => {
    const p = await project('query-env-twins', {
      'reeval.config.ts': fakeConfig(),
      'skills/greet/SKILL.md': skill('greet'),
      'evals/one.eval.ts': `import { defineEval } from 'reeval'
import { defineEnvironment } from 'reeval'
import { fakeSandbox } from 'reeval/sandbox'
const a = defineEnvironment('alpha', ({ skill }) => ({
  sandbox: fakeSandbox(),
  skills: [skill.local('../skills/greet')],
}))
export default defineEval({
  environment: a,
  async task(c) {
    await c.send('x')
    throw new Error('no')
  },
})
`,
      'evals/two.eval.ts': `import { defineEval } from 'reeval'
import { defineEnvironment } from 'reeval'
import { fakeSandbox } from 'reeval/sandbox'
const b = defineEnvironment('beta', ({ skill }) => ({
  sandbox: fakeSandbox(),
  skills: [skill.local('../skills/greet')],
}))
export default defineEval({
  environment: b,
  async task(c) {
    await c.send('x')
    throw new Error('no')
  },
})
`,
    })
    assert.equal((await runCli(p.dir)).code, 1)
    const envs = await query(p.dir, 'SELECT name, digest FROM environments ORDER BY name')
    assert.deepEqual(
      envs.map((r) => r.name),
      ['alpha', 'beta'],
    )
    assert.equal(envs[0]?.digest, envs[1]?.digest, 'the same contents share a digest')
    const reads = await query(p.dir, 'SELECT eval_key, skill FROM skill_reads ORDER BY eval_key')
    assert.deepEqual(
      reads.map((r) => r.skill),
      ['greet', 'greet'],
    )
    const failing = await query(p.dir, 'SELECT environment, skill FROM failing_trials')
    assert.deepEqual(failing.map((r) => `${r.environment}:${r.skill}`).sort(), [
      'alpha:greet',
      'beta:greet',
    ])
    const joined = await query(
      p.dir,
      `SELECT c.environment AS cell, e.name AS env FROM cells c
       JOIN environments e ON e.run_id = c.run_id AND e.name = c.environment
         AND e.digest = c.environment_digest
       ORDER BY cell`,
    )
    assert.deepEqual(
      joined.map((r) => `${r.cell}:${r.env}`),
      ['alpha:alpha', 'beta:beta'],
    )
  })

  test('drift names the changed part; flaky cells are found', async () => {
    const p = await project('query-drift', {
      'reeval.config.ts': fakeConfig({
        judge: '{ model: fakeJudge({ score: Number(process.env.REEVAL_TEST_SCORE ?? 0.9) }) }',
      }),
      'evals/helpers.ts': "export const prompt = 'go'\n",
      'evals/unrelated.ts': 'export const x = 1\n',
      'evals/flaky.eval.ts': `import { defineEval } from 'reeval'
import { prompt } from './helpers.ts'
export default defineEval({
  trials: 3,
  gate: false,
  async task(c) {
    await c.send(prompt)
    if (c.trial.n === 2) throw new Error('the second trial fails')
  },
})
`,
      'evals/judged.eval.ts': `import { defineEval } from 'reeval'
import { judge } from 'reeval/graders'
import { prompt } from './helpers.ts'
export default defineEval({
  graders: [judge('Is it fine?', { inputs: { diff: true } })],
  async task(c) {
    await c.send(prompt)
  },
})
`,
    })
    assert.equal((await runCli(p.dir)).code, 0)
    await writeFile(join(p.dir, 'evals/unrelated.ts'), 'export const x = 2\n')
    assert.equal((await runCli(p.dir)).code, 0)
    assert.deepEqual(await query(p.dir, 'drift'), [], 'twin: an unrelated file is no drift')

    await writeFile(join(p.dir, 'evals/helpers.ts'), "export const prompt = 'go!'\n")
    assert.equal((await runCli(p.dir)).code, 0)
    assert.deepEqual(await query(p.dir, 'drift'), [], 'twin: a helper the evals import is no drift')

    for (const file of ['flaky.eval.ts', 'judged.eval.ts']) {
      const source = readFileSync(join(p.dir, 'evals', file), 'utf8')
      await writeFile(
        join(p.dir, 'evals', file),
        source.replaceAll('send(prompt)', "send(prompt + '?')"),
      )
    }
    assert.equal((await runCli(p.dir, ['run'], { env: { REEVAL_TEST_SCORE: '0.1' } })).code, 1)
    const drift = await query(p.dir, 'SELECT eval_key, changed FROM drift ORDER BY eval_key')
    assert.deepEqual(drift, [
      { eval_key: 'flaky', changed: 'sources' },
      { eval_key: 'judged', changed: 'sources' },
    ])

    const [flaky] = await query(p.dir, 'flaky_cells')
    assert.deepEqual(
      [flaky?.eval_key, flaky?.cell_key, flaky?.pass, flaky?.counted, flaky?.pass_rate],
      ['flaky', 'fake/fake/fake', 6, 9, 0.667],
      'grouped by fingerprint: three runs at the first, one at the second',
    )
  })
})

describe('reeval query plumbing', () => {
  test('statements are counted outside quotes and comments', () => {
    const cases: Array<[string, number]> = [
      ['SELECT 1', 1],
      ['SELECT 1;', 1],
      ['SELECT 1; SELECT 2', 2],
      ["SELECT ';'", 1],
      ['SELECT 1 -- ; not a statement', 1],
      ['SELECT 1 /* ; */ ;', 1],
      ['SELECT "a;b" FROM t;  ', 1],
      ['', 0],
    ]
    for (const [sql, n] of cases) assert.equal(statementCount(sql), n, sql)
  })

  test("a tool call's subagent is the id its trajectory line names, null for the agent's own", () => {
    const line = (subagent?: string) =>
      ({
        turn: 0,
        type: 'tool',
        toolCallId: 't',
        tool: 'Bash',
        kind: 'shell',
        input: { command: 'ls' },
        ok: true,
        startedAt: 0,
        durationMs: 1,
        ...(subagent ? { subagent } : {}),
      }) as TrajectoryLine
    assert.deepEqual(
      toolCalls([line(), line('s1')]).map((c) => c.subagent),
      [null, 's1'],
    )
  })

  test(':run is found outside quotes and comments only', () => {
    const cases: Array<[string, boolean]> = [
      ['SELECT * FROM runs WHERE run_id = :run', true],
      ['SELECT $run', true],
      ['SELECT @run', true],
      ["SELECT ':run'", false],
      ['SELECT ":run" FROM t', false],
      ['SELECT 1 -- :run', false],
      ['SELECT 1 /* :run */', false],
      ['SELECT :runner', false],
      ['SELECT run FROM t', false],
    ]
    for (const [sql, uses] of cases) assert.equal(usesRunParameter(sql), uses, sql)
  })

  test('the Node floor is where node:sqlite arrives, in engines too', () => {
    assert.ok(nodeAtLeast('22.16.0') && nodeAtLeast('v24.1.0') && nodeAtLeast('23.0.0'))
    assert.ok(!nodeAtLeast('22.15.1') && !nodeAtLeast('22.6.0') && !nodeAtLeast('20.19.0'))
    const pkg = JSON.parse(readFileSync(join(pkgRoot, 'package.json'), 'utf8'))
    assert.equal(pkg.engines.node, `>=${SQLITE_NODE.replace(/\.0$/, '')}`)
  })
})

describe('tool-call classes', () => {
  const ctx: ClassContext = {
    skills: ['fui-new'],
    skillDirs: SKILL_DIRS,
    files: [
      '~/.agents/skills/fui-new/SKILL.md',
      '~/.agents/skills/fui-new/references/react.md',
      '~/.agents/skills/fui-new/references/angular.md',
      'AGENTS.md',
    ],
    mcp: ['docs'],
    verify: ['test -s src/App.tsx'],
  }
  const cls = (tool: string, target: string) => classifyCall(tool, target, ctx)

  test('a read of a placed file is context, by absolute path, ~ or a glob', () => {
    assert.deepEqual(cls('read', '/home/reeval/.agents/skills/fui-new/SKILL.md'), {
      class: 'context',
      files: ['~/.agents/skills/fui-new/SKILL.md'],
    })
    assert.deepEqual(cls('shell', 'cat ~/.agents/skills/*/references/{react,core}.md'), {
      class: 'context',
      files: ['~/.agents/skills/fui-new/references/react.md'],
    })
    assert.deepEqual(cls('read', 'AGENTS.md'), { class: 'context', files: ['AGENTS.md'] })
    assert.equal(cls('shell', 'ls ~/.agents/skills/fui-new/references').class, 'context')
    assert.equal(cls('Skill', 'fui-new').class, 'context')
    assert.equal(cls('mcp__docs__search', '{"q":"x"}').class, 'context')
    assert.deepEqual(
      cls('shell', `/bin/bash -lc "sed -n '1,260p' /home/reeval/.agents/skills/fui-new/SKILL.md"`),
      { class: 'context', files: ['~/.agents/skills/fui-new/SKILL.md'] },
    )
    assert.deepEqual(
      cls('glob', '**/SKILL.md'),
      { class: 'workspace', files: [] },
      'a glob from the workspace never reaches home',
    )
    assert.equal(toolTarget({ skill: 'fui-new' }, 'Skill'), 'fui-new')
    assert.deepEqual(cls('Skill', toolTarget({ skill: 'fui-new' }, 'Skill')).files, [
      '~/.agents/skills/fui-new/SKILL.md',
    ])
  })

  test('digging in installed packages is dependency; an exclusion of them is not', () => {
    assert.equal(cls('read', 'node_modules/@fui/react/index.d.ts').class, 'dependency')
    assert.equal(
      cls(
        'shell',
        'grep -rn "onSignIn|SignInAuthScreenProps" node_modules/@fui/react/dist/index.d.ts',
      ).class,
      'dependency',
    )
    assert.equal(cls('shell', 'npx fui --help').class, 'dependency')
    assert.equal(
      cls('shell', 'find . -maxdepth 3 -not -path "*/node_modules/*" -type f').class,
      'workspace',
    )
    assert.equal(
      cls('shell', 'find . -path ./node_modules -prune -o -name "*.tsx" -print').class,
      'workspace',
    )
    assert.equal(cls('shell', 'grep -rn signIn . --exclude-dir=node_modules').class, 'workspace')
    assert.equal(cls('shell', "rg signIn -g '!node_modules'").class, 'workspace')
    assert.equal(cls('shell', 'ls | grep -v node_modules').class, 'workspace')
    assert.equal(cls('shell', '[ -d node_modules ] && echo yes').class, 'workspace')
  })

  test('checks, builds and the web have their own classes; the rest is workspace', () => {
    assert.equal(cls('shell', 'test -s src/App.tsx').class, 'verify')
    assert.equal(cls('shell', 'npx tsc --noEmit').class, 'verify')
    assert.equal(cls('bash', 'pnpm run build').class, 'verify')
    assert.equal(cls('shell', 'curl -s https://example.com/docs').class, 'web')
    assert.equal(cls('web_fetch', 'https://example.com').class, 'web')
    assert.equal(cls('edit', 'src/App.tsx').class, 'workspace')
    assert.equal(cls('read', 'docs/skills.md').class, 'workspace')
  })

  test('a skill the environment did not place is context too, by where it was', () => {
    assert.equal(cls('read', '~/.agents/skills/other/SKILL.md').class, 'context')
    assert.equal(cls('Skill', 'other').class, 'context')
    const uses = (tool: string, target: string) => skillUses(tool, target, ['fui-new'], SKILL_DIRS)
    assert.deepEqual(uses('read', '/workspace/.claude/skills/relic-routing/SKILL.md'), [
      { skill: 'relic-routing', source: 'skill-dir' },
    ])
    const command =
      'cat .cursor/skills/relic-routing/references/params.md ~/.agents/skills/fui-new/SKILL.md'
    assert.deepEqual(
      skillUses('shell', command, ['fui-new'], SKILL_DIRS, ['relic-routing']),
      [
        { skill: 'fui-new', source: 'placed' },
        { skill: 'relic-routing', source: 'skill-dir' },
      ],
      'a file under a skill the context had',
    )
    assert.deepEqual(
      uses('shell', command),
      [{ skill: 'fui-new', source: 'placed' }],
      'a file under some other skills/<name> may be a directory of skills',
    )
    assert.deepEqual(uses('shell', 'cd ~/.agents/skills/r0/contract-probe'), [])
    assert.deepEqual(
      uses(
        'read',
        '/home/reeval/.ai-sdk-harness/.harness-bootstrap/goose/home/.config/goose/skills/g/SKILL.md',
      ),
      [{ skill: 'g', source: 'skill-dir' }],
      "an adapter's private home is the agent's home",
    )
    assert.deepEqual(
      uses('read', '/root/.pub-cache/hosted/pub.dev/relic-1.2.0/skills/relic-routing/SKILL.md'),
      [{ skill: 'relic-routing', source: 'elsewhere' }],
      'a SKILL.md outside the skill directories, such as a package cache',
    )
    assert.deepEqual(
      uses('read', '/root/.pub-cache/hosted/pub.dev/relic-1.2.0/skills/relic-routing/README.md'),
      [],
      'elsewhere, only the SKILL.md is a skill',
    )
    assert.deepEqual(uses('Skill', 'dart:relic-routing'), [
      { skill: 'dart:relic-routing', source: 'skill-dir' },
    ])
    assert.deepEqual(uses('Skill', 'house:fui-new'), [{ skill: 'fui-new', source: 'placed' }])
    for (const listing of [
      'ls .claude/skills',
      'ls .claude/skills/relic-routing',
      'cat .claude/skills/*/SKILL.md',
      'find . -not -path "*/.claude/skills/x/*"',
    ]) {
      assert.deepEqual(uses('shell', listing), [], listing)
    }
    assert.equal(
      skillDirSkill('.claude/skills/relic-routing/SKILL.md', SKILL_DIRS),
      'relic-routing',
    )
    assert.equal(skillDirSkill('~/.agents/skills/x/SKILL.md', SKILL_DIRS), 'x')
    assert.equal(skillDirSkill('.claude/skills/x/references/a.md', SKILL_DIRS), undefined)
    assert.equal(skillDirSkill('~/.cursor/skills-cursor/x/SKILL.md', SKILL_DIRS), undefined)
  })

  test('glob words never throw: [ is literal, and braces hold globs, not regexes', () => {
    for (const command of ['echo [foo', 'cat {a[0,b}', 'ls {x*,b[}', 'cat {?,(}', 'ls *[']) {
      assert.deepEqual(cls('shell', command), { class: 'workspace', files: [] }, command)
    }
    assert.deepEqual(cls('shell', 'cat ~/.agents/skills/fui-new/references/{re*,x}.md'), {
      class: 'context',
      files: ['~/.agents/skills/fui-new/references/react.md'],
    })
    assert.equal(cls('shell', 'cat AGENTS.m[d]').class, 'workspace')
  })

  test('the text a heredoc writes to a file is not what the command reads or runs', () => {
    const pad = 'x'.repeat(320)
    const write = (body: string) => `cat > NOTES.md <<'EOF'\n${pad}\n${body}\nEOF`
    assert.deepEqual(cls('shell', write('See AGENTS.md')), { class: 'workspace', files: [] })
    assert.equal(cls('shell', write('"test": "vitest"')).class, 'workspace')
    assert.equal(cls('shell', write("import x from '../node_modules/y'")).class, 'workspace')
    assert.deepEqual(
      skillsUsed('shell', write('~/.agents/skills/fui-new/SKILL.md'), ['fui-new']),
      [],
    )
    assert.equal(
      cls('shell', `/bin/bash -lc "cat <<'EOF' > NOTES.md\n${pad}\nnpx tsc\nEOF"`).class,
      'workspace',
    )
    assert.equal(
      cls('shell', `python3 - <<'EOF'\n${pad}\nprint(open('.agents/skills/fui-new/SKILL.md'))\nEOF`)
        .class,
      'context',
      'a heredoc another program reads stays',
    )
    assert.equal(cls('shell', `cat <<'EOF' | sh\n${pad}\nnpx tsc\nEOF`).class, 'verify')
    assert.equal(
      cls('shell', `cat > ~/.agents/skills/fui-new/SKILL.md <<'EOF'\n${pad}\nEOF`).class,
      'context',
    )
  })
})

describe('context_use and skill_files on recorded runs', () => {
  const makeSkillRun = async (name: string) => {
    const p = await project(name, {
      'reeval.config.ts': fakeConfig({
        harness: `{ script: [[
          { exec: 'cat ~/.agents/skills/contract-probe/SKILL.md' },
          { reply: 'done' },
        ]] }`,
        extra: "history: { artifacts: 'all' },",
      }),
      'skills/contract-probe/SKILL.md': skill('contract-probe'),
      'evals/skill.eval.ts': `import { defineEnvironment, defineEval } from 'reeval'
import { fakeSandbox } from 'reeval/sandbox'
const skilled = defineEnvironment('skilled', ({ skill }) => ({
  sandbox: fakeSandbox(),
  skills: [skill.local('../skills/contract-probe')],
}))
export default defineEval({
  environment: skilled,
  async task(c) { await c.send('go') },
})
`,
    })
    const r = await runCli(p.dir, ['run'])
    assert.equal(r.code, 0, r.stdout + r.stderr)
    return p
  }

  test('opened placed SKILL.md; context_use and skill_reads track skill reads', async () => {
    const p = await makeSkillRun('query-context-use')
    const reads = await query(p.dir, 'SELECT skill, reads FROM skill_reads ORDER BY skill')
    assert.deepEqual(reads, [{ skill: 'contract-probe', reads: 1 }])
    const classes = await query(p.dir, 'SELECT DISTINCT class FROM tool_calls ORDER BY class')
    assert.ok(classes.length > 0)
  })

  test('skill_reads sees placed skill use, as toHaveCalledSkill does', async () => {
    const p = await makeSkillRun('query-skill-reads')
    const rows = await query(p.dir, 'SELECT skill, reads FROM skill_reads ORDER BY skill')
    assert.deepEqual(rows, [{ skill: 'contract-probe', reads: 1 }])
  })

  test('a trial whose trajectory is gone has no skill_files or skill_reads rows', async () => {
    const p = await makeSkillRun('query-missing-traj')
    const { run, dir } = readRun(p.dir)
    const ref = run.evals[0]?.trials[0]?.finalState.files.trajectory
    assert.ok(ref)
    rmSync(join(dir, ...ref.path.split('/')))
    assert.deepEqual(await query(p.dir, 'SELECT trial_id FROM skill_files'), [])
    assert.deepEqual(await query(p.dir, 'SELECT trial_id FROM skill_reads'), [])
  })
})
