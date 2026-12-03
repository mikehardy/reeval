// The report's per-trial facts (`trialFacts`) against `reeval query`'s projection of the same
// trajectories, on every corpus run, and what a report holds with and without the trajectories.
import assert from 'node:assert/strict'
import { cpSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { corpusEntries, HISTORY_DIR } from '../scripts/schema/corpus.ts'
import { nodeAtLeast, openHistoryDb } from '../src/history/db.ts'
import { leveledArchiveFiles } from '../src/history/files.ts'
import { readReportInputs } from '../src/history/report-inputs.ts'
import type { RunRecord, TrialRecord } from '../src/history/types.ts'
import { type TrialFacts, trialFacts } from '../src/view/classify.ts'
import { trajectoryByLine } from '../src/view/model.ts'
import { readableRecord } from '../src/view/record.ts'
import { buildRunReport, readableRunReport, runReportSchema } from '../src/view/report/index.ts'
import { tempDir } from './helpers.ts'

const entries = corpusEntries()

const recordOf = (raw: Record<string, unknown>) =>
  readableRecord(structuredClone(raw) as unknown as RunRecord)

const trialsOf = (record: RunRecord) => record.evals.flatMap((e) => e.trials)

const failed = (a: TrialRecord) => a.outcome !== 'pass'

/** `history.db`'s rows for one trial, counted as `TrialFacts` counts them. */
function projected(
  db: Awaited<ReturnType<typeof openHistoryDb>>,
  runId: string,
  key: string,
): TrialFacts {
  const where = 'WHERE run_id = ? AND trial_key = ?'
  const calls = db.query(`SELECT class, COUNT(*) AS n FROM tool_calls ${where} GROUP BY class`, [
    runId,
    key,
  ]).rows as Array<{ class: keyof TrialFacts['byClass']; n: number }>
  const byClass = { context: 0, dependency: 0, web: 0, verify: 0, workspace: 0 }
  for (const c of calls) byClass[c.class] = Number(c.n)
  const skills = db.query(
    `SELECT skill, source, COUNT(*) AS reads, MIN(line) AS firstLine FROM skill_uses ${where}
     GROUP BY skill, source ORDER BY firstLine, skill, source`,
    [runId, key],
  ).rows as TrialFacts['skills']
  const contextFiles = db.query(
    `SELECT path, COUNT(*) AS reads, MIN(line) AS firstLine FROM context_reads ${where}
     GROUP BY path ORDER BY firstLine, path`,
    [runId, key],
  ).rows as TrialFacts['contextFiles']
  return {
    toolCalls: Object.values(byClass).reduce((a, b) => a + b, 0),
    byClass,
    skills: skills.map((s) => ({ ...s, reads: Number(s.reads), firstLine: Number(s.firstLine) })),
    contextFiles: contextFiles.map((f) => ({
      ...f,
      reads: Number(f.reads),
      firstLine: Number(f.firstLine),
    })),
  }
}

/** `facts` with its skills and files in the order `projected` sorts them. */
const sorted = (facts: TrialFacts): TrialFacts => ({
  ...facts,
  skills: [...facts.skills].sort(
    (a, b) =>
      a.firstLine - b.firstLine ||
      a.skill.localeCompare(b.skill) ||
      a.source.localeCompare(b.source),
  ),
  contextFiles: [...facts.contextFiles].sort(
    (a, b) => a.firstLine - b.firstLine || a.path.localeCompare(b.path),
  ),
})

describe('trialFacts', () => {
  test("agrees with history.db's tool_calls, skill_uses and context_reads on every corpus run", {
    skip: !nodeAtLeast(process.versions.node) && 'reeval query needs Node 22.16',
  }, async () => {
    let trials = 0
    let calls = 0
    let skills = 0
    let files = 0
    for (const entry of entries) {
      const root = tempDir(`facts-${entry.name}`)
      const history = join(root, HISTORY_DIR)
      cpSync(join(entry.dir, HISTORY_DIR), history, { recursive: true })
      const db = await openHistoryDb(root, history)
      try {
        for (const run of entry.runs) {
          const record = recordOf(run.raw)
          const { facts } = await readReportInputs(join(history, record.runId), record)
          for (const a of trialsOf(record)) {
            const mine = facts?.get(a.key)
            const where = `${entry.name} ${record.runId} ${a.key}`
            if (!mine) {
              assert.equal(a.finalState.files.trajectory, undefined, `${where}: a kept trajectory`)
              continue
            }
            trials++
            calls += mine.toolCalls
            skills += mine.skills.length
            files += mine.contextFiles.length
            assert.deepEqual(sorted(mine), projected(db, record.runId, a.key), where)
          }
        }
      } finally {
        db.close()
      }
    }
    assert.ok(trials > 0, 'the corpus has trajectories')
    assert.ok(calls >= 0 && skills >= 0 && files >= 0)
  })

  test("finds a trial's environment by its key, not by object identity", async () => {
    let compared = 0
    for (const entry of entries) {
      for (const run of entry.runs) {
        const record = recordOf(run.raw)
        const { facts } = await readReportInputs(join(entry.dir, HISTORY_DIR, record.runId), record)
        for (const a of trialsOf(record)) {
          const ref = a.finalState.files.trajectory
          const kept = facts?.get(a.key)
          if (!ref || !kept) continue
          const text = readFileSync(join(entry.dir, HISTORY_DIR, record.runId, ref.path), 'utf8')
          const clone = structuredClone(a)
          assert.deepEqual(trialFacts(record, clone, trajectoryByLine(text)), kept, a.key)
          compared++
        }
      }
    }
    assert.ok(compared > 0, 'compared cloned trials against stored facts')
  })

  test('numbers lines as the file does, past blank and unreadable ones', () => {
    const entry = entries.find((e) => e.name === 'fake-matrix') ?? entries[0]
    assert.ok(entry)
    const record = recordOf(entry.runs[0]?.raw as Record<string, unknown>)
    const a = trialsOf(record)[0] as TrialRecord
    const tool = JSON.stringify({ type: 'tool', turn: 1, tool: 'bash', input: { command: 'ls' } })
    const facts = trialFacts(record, a, trajectoryByLine(`\n{oops\n${tool}\n`))
    assert.equal(facts.toolCalls, 1)
    assert.equal(facts.byClass.workspace, 1)
    assert.deepEqual(trajectoryByLine(`\n{oops\n${tool}`).slice(0, 2), [null, null])
  })
})

describe("the report's facts", () => {
  test('are on every trial row whose trajectory was read, and absent on the others', async () => {
    let withFacts = 0
    let without = 0
    for (const entry of entries) {
      for (const run of entry.runs) {
        const record = recordOf(run.raw)
        if (record.evals.length === 0) continue
        const runDir = join(entry.dir, HISTORY_DIR, record.runId)
        const inputs = await readReportInputs(runDir, record)
        const report = buildRunReport(record, inputs)
        runReportSchema.parse(JSON.parse(JSON.stringify(report)))
        for (const row of report.trials) {
          const kept = inputs.facts?.get(row.key)
          if (kept) {
            withFacts++
            assert.deepEqual(row.facts, kept, `${record.runId} ${row.key}`)
          } else {
            without++
            assert.equal('facts' in row, false, `${record.runId} ${row.key}`)
          }
        }
        const bare = buildRunReport(record, { ...inputs, facts: undefined })
        assert.ok(
          bare.trials.every((r) => !('facts' in r)),
          `${record.runId}: no facts without them`,
        )
      }
    }
    assert.ok(withFacts > 0 && without > 0, `${withFacts} rows with facts, ${without} without`)
  })

  test('readReportInputs reads none without the record', async () => {
    const entry = entries.find((e) =>
      e.runs.some((r) => trialsOf(recordOf(r.raw)).some((a) => a.finalState.files.trajectory)),
    )
    assert.ok(entry)
    const run = entry.runs.find((r) =>
      trialsOf(recordOf(r.raw)).some((a) => a.finalState.files.trajectory),
    ) as (typeof entry.runs)[number]
    const record = recordOf(run.raw)
    const runDir = join(entry.dir, HISTORY_DIR, record.runId)
    assert.equal((await readReportInputs(runDir)).facts, undefined)
    assert.ok((await readReportInputs(runDir, record)).facts?.size)
  })

  test("are absent, not empty, on the passing trials whose trajectories 'evidence' drops", async () => {
    const entry = entries.find((e) => e.name === 'with-layouts') ?? entries[0]
    assert.ok(entry)
    const run = entry.runs[0]
    assert.ok(run)
    const dir = join(tempDir('facts-evidence'), 'history')
    cpSync(join(entry.dir, HISTORY_DIR), dir, { recursive: true })
    const orig = recordOf(run.raw)
    const donor = trialsOf(orig).find((a) => a.finalState.files.trajectory)
    assert.ok(donor?.finalState.files.trajectory)
    const passingEval = orig.evals.find(
      (e) => !failed(e) && e.trials.some((a) => !failed(a) && !a.finalState.files.trajectory),
    )
    const passingTrial = passingEval?.trials.find(
      (a) => !failed(a) && !a.finalState.files.trajectory,
    )
    assert.ok(passingEval && passingTrial)
    const record = structuredClone(orig)
    record.artifacts = 'all'
    const targetTrial = record.evals
      .find((e) => e.key === passingEval.key)
      ?.trials.find((a) => a.key === passingTrial.key)
    assert.ok(targetTrial)
    targetTrial.finalState.files.trajectory = { ...donor.finalState.files.trajectory }
    writeFileSync(join(dir, `${record.runId}.json`), JSON.stringify(record))

    const made = await leveledArchiveFiles(dir, record.runId, 'evidence', { skipSecretScan: true })
    assert.ok('files' in made)
    const file = made.files.find((f) => f.path === `${record.runId}/report.json`)
    assert.ok(file, 'the archive has report.json')
    const report = readableRunReport(JSON.parse(Buffer.from(file.data).toString()))
    const passRow = report.trials.find((r) => r.key === targetTrial.key)
    const failRow = report.trials.find((r) => r.key === donor.key)
    assert.ok(passRow && failRow)
    assert.equal(
      'facts' in passRow,
      false,
      `${passRow.key} passed, so evidence dropped its trajectory`,
    )
    assert.ok(failRow.facts, `${failRow.key} failed, so it keeps its trajectory and its facts`)
  })

  test('count the source of the checked skill, once for each trial that found it', () => {
    const record = entries
      .flatMap((entry) => entry.runs.map((r) => recordOf(r.raw)))
      .find((r) => r.evals.some((e) => e.trials.length >= 4))
    assert.ok(record, 'a corpus eval has four trials')
    const e = record.evals.find((x) => x.trials.length >= 4)
    assert.ok(e)
    const [one, two, three, four] = e.trials
    assert.ok(one && two && three && four)
    e.compare = undefined
    const check = (status: 'pass' | 'fail', label = 'toHaveCalledSkill x') =>
      [
        {
          label,
          labelled: label !== 'toHaveCalledSkill x',
          matcher: 'toHaveCalledSkill',
          status,
        },
      ] as NonNullable<TrialRecord['assertions']>
    for (const a of [one, two, three, four]) a.outcome = 'pass'
    one.assertions = check('pass')
    two.assertions = check('pass')
    three.assertions = check('fail')
    four.assertions = check('pass', 'found the skill')
    type Use = [skill: string, source: TrialFacts['skills'][number]['source'], line: number]
    const facts = (...uses: Use[]): TrialFacts => ({
      toolCalls: uses.length,
      byClass: { context: uses.length, dependency: 0, web: 0, verify: 0, workspace: 0 },
      skills: uses.map(([skill, source, firstLine]) => ({ skill, source, reads: 1, firstLine })),
      contextFiles: [],
    })
    const evals = [e.key]
    const discovery = (f?: Map<string, TrialFacts>) =>
      buildRunReport(record, { evals, facts: f }).evals[0]?.discovery.find(
        (d) => d.what === 'skill',
      )
    assert.deepEqual(discovery()?.sources, [])
    const uses = new Map([
      // Two skills: only the checked one, x, counts.
      [one.key, facts(['y', 'placed', 1], ['x', 'elsewhere', 3])],
      // x from two sources: its first use counts.
      [two.key, facts(['x', 'elsewhere', 9], ['x', 'skill-dir', 4])],
      [three.key, facts(['x', 'skill-dir', 2])],
      [four.key, facts(['plugin:x', 'placed', 2])],
    ])
    const ownLabel = discovery(uses)
    assert.equal(ownLabel?.found.text, '3 of 4')
    assert.deepEqual(
      ownLabel?.sources,
      [
        { source: 'skill-dir', count: 1 },
        { source: 'elsewhere', count: 1 },
      ],
      "a check with a label of its own doesn't name the skill, so its trial counts in none",
    )
    four.assertions = check('pass')
    const all = discovery(uses)
    assert.deepEqual(all?.sources, [
      { source: 'placed', count: 1 },
      { source: 'skill-dir', count: 1 },
      { source: 'elsewhere', count: 1 },
    ])
    assert.equal(
      all?.sources.reduce((n, s) => n + s.count, 0),
      all?.found.k,
      'the sources sum to found',
    )
  })

  test('read the checked skill from a passing, unnegated check with its default label only', () => {
    const record = entries
      .flatMap((entry) => entry.runs.map((r) => recordOf(r.raw)))
      .find((r) => r.evals.some((e) => e.trials.length >= 1))
    assert.ok(record)
    const e = record.evals.find((x) => x.trials.length >= 1)
    assert.ok(e)
    e.compare = undefined
    const [a, ...rest] = e.trials
    assert.ok(a)
    for (const b of rest) b.assertions = []
    a.outcome = 'pass'
    const facts = new Map<string, TrialFacts>([
      [
        a.key,
        {
          toolCalls: 3,
          byClass: { context: 3, dependency: 0, web: 0, verify: 0, workspace: 0 },
          skills: [
            { skill: 'x', source: 'placed', reads: 1, firstLine: 1 },
            { skill: 'y', source: 'elsewhere', reads: 1, firstLine: 2 },
            { skill: 'z', source: 'skill-dir', reads: 1, firstLine: 3 },
          ],
          contextFiles: [],
        },
      ],
    ])
    type Check = [matcher: string, label: string, status: 'pass' | 'fail', labelled?: boolean]
    const sources = (...checks: Check[]) => {
      a.assertions = checks.map(([matcher, label, status, labelled = false]) => ({
        label,
        labelled,
        matcher,
        status,
      })) as NonNullable<TrialRecord['assertions']>
      const d = buildRunReport(record, { evals: [e.key], facts }).evals[0]?.discovery.find(
        (x) => x.what === 'skill',
      )
      assert.equal(d?.found.text, '1 of 1', 'the trial found the skill')
      return d?.sources
    }
    const placed = [{ source: 'placed', count: 1 }]
    assert.deepEqual(
      sources(['toHaveCalledSkill', 'toHaveCalledSkill x #2', 'pass']),
      placed,
      'a repeated check',
    )
    assert.deepEqual(
      sources(['poll.toHaveCalledSkill', 'poll.toHaveCalledSkill x', 'pass']),
      placed,
      'a prefixed matcher',
    )
    assert.deepEqual(
      sources(['not.toHaveCalledSkill', 'not.toHaveCalledSkill z', 'pass']),
      [],
      'a negated check checks no skill it used',
    )
    assert.deepEqual(
      sources(
        ['toHaveCalledSkill', 'toHaveCalledSkill x', 'fail'],
        ['not.toHaveCalledSkill', 'not.toHaveCalledSkill q', 'pass'],
      ),
      [],
      'a failing check names no skill the trial found',
    )
    assert.deepEqual(
      sources(
        ['toHaveCalledSkill', 'toHaveCalledSkill y', 'fail'],
        ['toHaveCalledSkill', 'toHaveCalledSkill x', 'pass'],
      ),
      placed,
      'an earlier failing check on another skill',
    )
    assert.deepEqual(
      sources(['toHaveCalledSkill', 'toHaveCalledSkill y', 'pass', true]),
      [],
      "a label of the eval's own, whatever it reads like, doesn't name the skill",
    )
  })
})
