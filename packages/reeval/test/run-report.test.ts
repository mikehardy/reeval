import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { describe, test } from 'node:test'
import { corpusEntries } from '../scripts/schema/corpus.ts'
import type { RunRecord } from '../src/history/types.ts'
import { FORBIDDEN_OUTPUT, runReportMarkdown } from '../src/renderer/markdown.ts'
import type { CompareRow } from '../src/view/compare.ts'
import { NewerSchemaError, readableRecord } from '../src/view/record.ts'
import {
  buildRunReport,
  REPORT_VERSION,
  readableRunReport,
  runReportSchema,
  trialAnchor,
  trialAnchorId,
} from '../src/view/report/index.ts'

function loadCorpusRun(name: string): RunRecord {
  const file = corpusEntries()
    .find((e) => e.name === name)
    ?.runs.at(-1)?.file
  assert.ok(file, `${name} has a run`)
  return readableRecord(JSON.parse(readFileSync(file, 'utf8')) as RunRecord)
}

function cloneRecord(name: string): RunRecord {
  return structuredClone(loadCorpusRun(name))
}

describe('buildRunReport', () => {
  test('parses with runReportSchema and emits clean GFM for every corpus entry', () => {
    for (const entry of corpusEntries()) {
      const file = entry.runs.at(-1)?.file
      if (!file) continue
      const record = readableRecord(JSON.parse(readFileSync(file, 'utf8')) as RunRecord)
      const report = buildRunReport(record, { links: { base: './' } })
      assert.doesNotThrow(() => runReportSchema.parse(report), entry.name)
      const md = runReportMarkdown(report)
      for (const forbidden of FORBIDDEN_OUTPUT) {
        assert.doesNotMatch(md, forbidden.pattern, `${entry.name}: ${forbidden.name}`)
      }
      assert.equal([...md.matchAll(/^# /gm)].length, 1, `${entry.name}: one H1`)
      assert.doesNotMatch(md, /\blinesAdded\b/, `${entry.name}: no measure enum keys`)
      assert.doesNotMatch(md, /\b(private|product)[ -]?study\b/i)
    }
  })

  test('single-eval filter promotes the eval name to H1 and omits the roster', () => {
    const record = loadCorpusRun('with-layouts')
    const key = record.evals[0]?.key
    assert.ok(key)
    const report = buildRunReport(record, { evals: [key], links: { base: './' } })
    assert.equal(report.single, true)
    assert.equal(report.evals.length, 1)
    assert.equal(report.roster.length, 0)
    const md = runReportMarkdown(report)
    assert.match(
      md,
      new RegExp(`^# ${report.header.title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 'm'),
    )
    assert.doesNotMatch(md, /^## .+\n\n`[^`]+`\. /m)
    assert.doesNotMatch(md, /^## Coding harness roster/m)
  })

  test('regression headline leads with worse/fixed and prior-run context', () => {
    const head = cloneRecord('with-layouts')
    const prior = cloneRecord('with-layouts')
    prior.runId = 'prior-run-id'
    prior.startedAt = '2026-01-02T12:00:00.000Z'
    prior.git = {
      sha: 'abcdef1234567890',
      branch: 'main',
      dirty: false,
      diffHash: null,
      remote: 'https://example.com/demo.git',
      worktreePatch: null,
    }
    prior.author = 'fixture-author'
    const evalKey = head.evals[0]!.key
    const rows: CompareRow[] = [
      {
        id: evalKey,
        status: 'regressed',
        base: 'pass',
        head: 'fail',
        gate: { base: 'all', head: 'all', rescored: 'pass' },
        perCell: [
          {
            key: 'cell',
            base: { pass: 2, fail: 0, lift: null, effort: null },
            head: { pass: 0, fail: 2, lift: null, effort: null },
          },
        ],
      },
    ]
    const report = buildRunReport(head, {
      evals: [evalKey],
      links: { base: './' },
      prior: {
        record: prior,
        rows,
        changes: [
          {
            field: 'judgeModel',
            label: 'judge model',
            base: 'a',
            head: 'b',
            outsideFingerprint: false,
          },
        ],
      },
    })
    assert.doesNotThrow(() => runReportSchema.parse(report))
    const primary = report.evals[0]!.headline.primary
    assert.equal(primary.kind, 'regression')
    if (primary.kind !== 'regression') return
    assert.equal(primary.worse, 1)
    assert.equal(primary.fixed, 0)
    assert.ok(primary.lead)
    assert.equal(primary.lead?.prior, '2 of 2')
    assert.equal(primary.lead?.current, '0 of 2')
    assert.equal(report.evals[0]!.headline.fairness, 'too-few-trials')
    assert.ok(report.integrity.some((i) => i.kind === 'fairness-floor'))
    const block = report.evals[0]!.primary
    assert.equal(block?.kind, 'regression')
    if (block?.kind === 'regression') {
      assert.equal(block.prior.runId, 'prior-run-id')
      assert.equal(block.prior.gitSha, 'abcdef1234567890')
      assert.ok(block.whatChanged.some((line) => /judge model/.test(line)))
    }
    const md = runReportMarkdown(report)
    assert.match(md, /\*\*1 worse: .+2 of 2 to 0 of 2\*\*/)
    assert.match(md, /Changes since 2026-01-02, abcdef1(?:, main)?, prior-run-id/)
    assert.match(md, /Prior run by fixture-author/)
    assert.match(md, /What changed/)
  })

  test('graded evals lead with their result against the gate, as reeval run prints it', () => {
    const report = buildRunReport(loadCorpusRun('with-layouts'), { links: { base: './' } })
    assert.doesNotThrow(() => runReportSchema.parse(report))
    const primary = (name: string) => report.evals.find((e) => e.name === name)?.headline.primary
    assert.equal(primary('choose')?.kind, 'gate')
    assert.equal(primary('explains-why-greet-js-fails')?.kind, 'gate')
    assert.equal(primary('greets-in-french')?.kind, 'gate')
    const md = runReportMarkdown(report)
    assert.match(md, /passRate\(0\.8\)/)
    const section = report.evals.find((e) => e.name === 'explains-why-greet-js-fails')!
    assert.equal(section.gated, true)
    assert.ok(section.gates.length > 0)
    assert.equal(section.gates[0]?.source, 'eval')
    assert.ok(section.cells.length > 0)
    assert.ok(section.cells[0]?.agent.harness)
    assert.ok(section.cells[0]?.metrics.passRate)
    const failingTrial = report.trials.find((t) => t.evalId === section.id && t.outcome === 'fail')
    assert.ok(failingTrial)
    assert.ok(
      failingTrial.whatHappened.length > 0,
      'failing trial carries deterministic whatHappened',
    )
    assert.ok(failingTrial.agent.harness)
    assert.ok(failingTrial.finalState)
    const passingTrial = report.trials.find((t) => t.outcome === 'pass')
    assert.ok(passingTrial)
    assert.equal(passingTrial.whatHappened, '', 'passing trial leaves whatHappened blank')
    const checksOnly = cloneRecord('with-layouts')
    const target = checksOnly.evals.find(
      (e) => e.name === 'greets-in-the-house-style-on-each-agent',
    )!
    for (const t of target.trials) {
      t.grades = []
      t.assertions = [
        { label: 'wrote greet.js', matcher: 'toHaveFile', status: 'pass', reason: null },
      ]
    }
    const checksReport = buildRunReport(checksOnly, { links: { base: './' } })
    assert.equal(
      checksReport.evals.find((e) => e.name === 'greets-in-the-house-style-on-each-agent')?.headline
        .primary.kind,
      'pass-rate',
      'an eval its assertions alone score keeps its pass rate',
    )
  })

  test('pass-rate headlines name found/used outcomes from discovery matchers', () => {
    const record = cloneRecord('with-layouts')
    const e = record.evals.find((ev) => !ev.compare && ev.outcome !== 'skipped') ?? record.evals[0]!
    for (const a of e.trials) {
      a.grades = []
      a.assertions = [
        {
          label: 'used skill',
          matcher: 'toHaveCalledSkill',
          status: 'pass',
          soft: false,
        },
      ]
    }
    const report = buildRunReport(record, { evals: [e.key], links: { base: './' } })
    const primary = report.evals[0]!.headline.primary
    assert.equal(primary.kind, 'pass-rate')
    if (primary.kind === 'pass-rate') assert.equal(primary.outcome, 'used')
    assert.match(runReportMarkdown(report), /\*\*\d+% used\*\*/)
  })

  test('pre-satisfied checks emit integrity and keep full wording', () => {
    const record = cloneRecord('with-layouts')
    const e = record.evals.find((ev) => !ev.compare) ?? record.evals[0]!
    const trial = e.trials.find((a) => a.outcome === 'pass' || a.outcome === 'fail')
    assert.ok(trial)
    trial.assertions = [
      {
        label: 'has index',
        matcher: 'toHaveFile',
        status: 'pass',
        soft: false,
        preSatisfied: true,
      },
      {
        label: 'skipped on baseline',
        matcher: 'toHaveCalledSkill',
        status: 'not_applicable',
        soft: true,
        reason: 'baseline has no skill',
      },
    ]
    const report = buildRunReport(record, { evals: [e.key], links: { base: './' } })
    assert.ok(report.integrity.some((i) => i.kind === 'pre-satisfied'))
    const task = report.evals[0]!.primary
    assert.equal(task?.kind, 'task')
    if (task?.kind !== 'task') return
    const pre = task.assertions.find((row) => row.label === 'has index')
    assert.ok(pre)
    assert.match(pre!.total.text, /pre-satisfied/)
    const na = task.assertions.find((row) => row.label === 'skipped on baseline')
    assert.ok(na)
    assert.equal(na!.total.reason, 'baseline has no skill')
    assert.match(na!.total.text, /baseline has no skill/)
  })

  test('diagnostic judges omit at-or-above tallies', () => {
    const record = cloneRecord('with-layouts')
    const e = record.evals.find((ev) => !ev.compare) ?? record.evals[0]!
    for (const a of e.trials.slice(0, 2)) {
      a.judgements = [
        {
          key: '0:diag',
          label: 'clarity',
          question: 'Is the change clear?',
          verdict: 'pass',
          score: 0.8,
          threshold: 0.5,
          model: 'fake',
        },
      ]
      // No toPass assertion → diagnostic; scored threshold must not invent an at-or-above tally.
      a.assertions = []
    }
    const report = buildRunReport(record, { evals: [e.key], links: { base: './' } })
    const judgments = report.evals[0]!.judgments
    assert.ok(judgments)
    assert.equal(judgments!.scores[0]!.threshold, null)
    assert.equal(judgments!.scores[0]!.atOrAbove, null)
    const md = runReportMarkdown(report)
    assert.match(md, /diagnostic/)
    assert.doesNotMatch(md, /At or above/)
  })

  test('A/B tables name pass-rate verdicts with product labels', () => {
    const record = loadCorpusRun('with-layouts')
    const e = record.evals.find((ev) => ev.compare)
    assert.ok(e)
    const report = buildRunReport(record, { evals: [e!.key], links: { base: './' } })
    const comparison = report.evals[0]!.primary
    assert.equal(comparison?.kind, 'comparison')
    if (comparison?.kind === 'comparison') {
      assert.ok(comparison.summary.every((row) => row.verdictScope === 'pass-rate'))
    }
    const md = runReportMarkdown(report)
    assert.match(md, /Pass-rate verdict/)
    assert.doesNotMatch(md, /\| made-worse \|/)
    assert.doesNotMatch(md, /\| pass-rate \|/)
  })

  test('cost header labels agent, judge, and basis', () => {
    const record = cloneRecord('with-layouts')
    record.cost = {
      agentUsd: { usd: 1.25, basis: 'reported', source: 'fixture' },
      judgeUsd: { usd: 0.25, basis: 'estimated', source: 'fixture' },
    }
    const report = buildRunReport(record, { links: { base: './' } })
    assert.ok(report.header.cost)
    assert.equal(report.header.cost!.basis, 'mixed')
    assert.ok(report.header.cost!.agent)
    assert.ok(report.header.cost!.judge)
    assert.ok(report.header.cost!.total)
    assert.match(runReportMarkdown(report), /agent \$.+, judge \$.+ \(mixed\)/)
  })

  test('colliding trajectory paths get distinct trial hrefs', () => {
    const record = cloneRecord('with-layouts')
    const e = record.evals.find((ev) => ev.compare && ev.trials.length >= 2)
    assert.ok(e)
    const [a, b] = e!.trials
    assert.ok(a && b)
    const shared = {
      path: 'shared/trajectory.jsonl',
      sha256: '0'.repeat(64),
      bytes: 1,
    }
    a.finalState.files.trajectory = shared
    b.finalState.files.trajectory = { ...shared }
    const report = buildRunReport(record, { evals: [e!.key], links: { base: './' } })
    const hrefs = report.trials.map((row) => row.href)
    assert.equal(new Set(hrefs).size, hrefs.length)
    assert.ok(hrefs.some((h) => h.includes('shared/trajectory.jsonl')))
    assert.ok(hrefs.includes(trialAnchor(b.key)), 'the second falls back to its anchor')
    assert.match(trialAnchor(b.key), /^#trial-[a-z0-9-]+$/)
  })

  test('trial anchors come from the stable key, the same in any report of the run, and each resolves', () => {
    const record = loadCorpusRun('with-layouts')
    const whole = buildRunReport(record)
    const lastSeq = (e: (typeof record.evals)[number]) =>
      Math.max(-1, ...e.trials.map((a) => a.seq ?? -1))
    const last = [...record.evals].sort((a, b) => lastSeq(b) - lastSeq(a))[0]
    assert.ok(last)
    const one = buildRunReport(record, { evals: [last.key] })
    const keyOf = (r: typeof whole) => new Map(r.trials.map((a) => [a.key, a]))
    const all = keyOf(whole)
    let renumbered = 0
    for (const row of one.trials) {
      const same = all.get(row.key)
      assert.ok(same, row.key)
      if (same.id !== row.id) renumbered++
      if (row.href.startsWith('#')) assert.equal(row.href, same.href, 'the anchor is the same')
    }
    assert.ok(renumbered > 0, 'the one-eval report numbers its trials from A1')
    const md = runReportMarkdown(whole)
    const targets = new Set([...md.matchAll(/<a id="([^"]+)"><\/a>/g)].map((m) => m[1]))
    assert.equal(targets.size, whole.trials.length, 'one anchor per trial, all distinct')
    for (const a of whole.trials) assert.ok(targets.has(trialAnchorId(a.key)), a.key)
    const links = [...md.matchAll(/\]\(#(trial-[^)]+)\)/g)].map((m) => m[1] as string)
    for (const link of links) assert.ok(targets.has(link), `#${link} has a target`)
    const cites = JSON.stringify(whole).match(/"id":"A\d+","key":"[^"]+"/g) ?? []
    assert.ok(cites.length > 0, 'every TrialRef carries its key')
  })

  test('text headlines disclose representative multi-answer collapse', () => {
    const record = cloneRecord('with-layouts')
    const e = record.evals.find((ev) => !ev.compare && ev.trials.length >= 2) ?? record.evals[0]!
    e.graders = []
    e.gates = []
    e.gated = false
    e.trials = e.trials.slice(0, 2).map((a) => ({
      ...a,
      assertions: [],
      grades: [],
      judgments: [],
      observations: [],
    }))
    e.answers = e.trials.map((a, i) => ({
      mode: 'freeform' as const,
      question: i === 0 ? 'What stood out?' : 'What else stood out?',
      model: 'fake',
      answer: `Answer ${i + 1}`,
      citations: [{ trialId: a.id, reason: 'observed' }],
      toolCalls: 1,
      steps: 1,
      tokens: { input: 10, output: 5 },
      durationMs: 20,
    }))
    const report = buildRunReport(record, { evals: [e.key], links: { base: './' } })
    const primary = report.evals[0]!.headline.primary
    assert.equal(primary.kind, 'text')
    if (primary.kind === 'text') {
      assert.equal(primary.leadRole, 'representative')
      assert.ok(primary.answered.k >= 2)
    }
    assert.match(runReportMarkdown(report), /Showing 1 of \d+ answers as representative/)
  })

  test("a text headline's quote cites a real trial, or is left out when it has none", () => {
    const textReport = (unnumbered: boolean) => {
      const record = cloneRecord('with-layouts')
      const e = record.evals.find((ev) => !ev.compare && ev.trials.length >= 1) ?? record.evals[0]!
      e.graders = []
      e.gates = []
      e.gated = false
      e.trials = e.trials.slice(0, 1).map((a) => ({
        ...a,
        seq: unnumbered ? null : a.seq,
        assertions: [],
        grades: [],
        judgments: [],
        observations: [],
      }))
      e.answers = [
        {
          mode: 'freeform',
          question: 'What stood out?',
          model: 'fake',
          answer: 'The tests',
          citations: [{ trialId: e.trials[0]!.id, reason: 'observed' }],
          toolCalls: 1,
          steps: 1,
          tokens: { input: 10, output: 5 },
          durationMs: 20,
        },
      ]
      return buildRunReport(record, { evals: [e.key], links: { base: './' } })
    }
    const cited = textReport(false).evals[0]!.headline.primary
    assert.equal(cited.kind, 'text')
    if (cited.kind === 'text') {
      assert.match(cited.lead?.trial.id ?? '', /^A\d+$/)
      assert.notEqual(cited.lead?.trial.href, '#')
    }
    const report = textReport(true)
    const uncited = report.evals[0]!.headline.primary
    assert.equal(uncited.kind, 'text')
    if (uncited.kind === 'text') {
      assert.equal(uncited.lead, null)
      assert.equal(uncited.leadRole, null)
    }
    assert.doesNotMatch(JSON.stringify(report), /"A\?"/)
    assert.doesNotMatch(runReportMarkdown(report), /\]\(#\)/)
  })
})

describe('readableRunReport', () => {
  const golden = () =>
    JSON.parse(
      readFileSync(new URL('./fixtures/summary/with-layouts/report.json', import.meta.url), 'utf8'),
    ) as Record<string, unknown>

  /** The report's `z.record` fields, whose own keys are data, not fields. */
  const RECORDS = new Set(['cells', 'counts', 'passAtK'])

  /** Adds `newerField` to every object in `value`, at every depth; returns how many it marked. */
  function markEveryObject(value: unknown, record = false): number {
    if (Array.isArray(value)) return value.reduce((n, v) => n + markEveryObject(v), 0)
    if (typeof value !== 'object' || value === null) return 0
    let n = record ? 0 : 1
    for (const [k, v] of Object.entries(value)) n += markEveryObject(v, RECORDS.has(k))
    if (!record) (value as Record<string, unknown>).newerField = { from: 'a newer reeval' }
    return n
  }

  test('passes unknown fields at every level, which the strict schema refuses', () => {
    const report = golden()
    const marked = markEveryObject(report)
    assert.ok(marked > 100, `marked ${marked} objects`)
    assert.throws(() => runReportSchema.parse(report))
    const read = readableRunReport(structuredClone(report))
    assert.deepEqual(read, report, 'every unknown field is kept')
  })

  test('still refuses a missing or mistyped field', () => {
    const missing = golden()
    delete (missing.header as Record<string, unknown>).title
    assert.throws(() => readableRunReport(missing), {
      message: "This report's header.title is missing: it must be a string",
    })
    const mistyped = golden()
    ;(mistyped.trials as Array<Record<string, unknown>>)[0]!.id = 7
    assert.throws(() => readableRunReport(mistyped, 'report.json'), {
      message: "report.json's trials[0].id must be a string (got 7)",
    })
    const empty = golden()
    empty.evals = []
    assert.throws(() => readableRunReport(empty), {
      message: "This report's evals must hold at least one eval (got [])",
    })
    for (const root of [42, null, []]) {
      assert.throws(() => readableRunReport(root), {
        message: `This report must be an object (got ${JSON.stringify(root)})`,
      })
    }
    const variant = golden()
    const section = (variant.evals as Array<Record<string, unknown>>)[0]!
    section.primary = { kind: 'future-kind' }
    assert.throws(
      () => readableRunReport(variant),
      /^Error: This report's evals\[0\]\.primary[^\n]+$/,
    )
  })

  test('reads a current-version corpus report cleanly', () => {
    const file = corpusEntries()
      .find((e) => e.name === 'with-layouts')
      ?.runs.at(-1)
      ?.file.replace(/\.json$/, '/report.json')
    assert.ok(file)
    const stored = JSON.parse(readFileSync(file, 'utf8')) as { reportVersion: number }
    assert.equal(stored.reportVersion, REPORT_VERSION)
    const read = readableRunReport(stored)
    assert.equal(read.reportVersion, REPORT_VERSION)
  })

  test('refuses a report from a newer reeval', () => {
    const newer = { ...golden(), reportVersion: REPORT_VERSION + 1 }
    assert.throws(() => readableRunReport(newer), NewerSchemaError)
    assert.throws(
      () => readableRunReport(newer),
      new RegExp(
        `This report was written by a newer reeval \\(reportVersion ${REPORT_VERSION + 1}; `,
      ),
    )
  })
})

describe('RunReport links', () => {
  test('links.base prefixes artifact links and links.record replaces the record href', () => {
    const record = loadCorpusRun('with-layouts')
    const plain = buildRunReport(record)
    assert.equal(plain.provenance.record, `../${record.runId}.json`, 'the record beside the folder')
    const base = `/runs/${record.runId}/files/`
    const hosted = buildRunReport(record, {
      links: { base, record: `/runs/${record.runId}/record` },
    })
    assert.equal(hosted.provenance.record, `/runs/${record.runId}/record`)
    const trajectories = hosted.trials.flatMap((a) => a.finalState.files.trajectory ?? [])
    assert.ok(trajectories.length > 0)
    for (const t of trajectories) assert.ok(t.startsWith(base), t)
    assert.doesNotMatch(JSON.stringify(hosted), /"\.\/[^"]+"/, 'no link is left relative to ./')
  })

  test('links.base is a folder with or without its trailing /', () => {
    const record = loadCorpusRun('with-layouts')
    const slashed = JSON.stringify(buildRunReport(record, { links: { base: 'https://h/x/' } }))
    const bare = JSON.stringify(buildRunReport(record, { links: { base: 'https://h/x' } }))
    assert.equal(bare, slashed)
    assert.match(bare, /"https:\/\/h\/x\/[a-z0-9-]+-[0-9a-f]{6}\//)
    assert.doesNotMatch(bare, /https:\/\/h\/x[^/]/)
    assert.equal(
      JSON.stringify(buildRunReport(record, { links: { base: './' } })),
      JSON.stringify(buildRunReport(record)),
      './ is the default',
    )
  })
})
