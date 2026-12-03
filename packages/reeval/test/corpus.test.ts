// Every reader against every run in the record corpus (test/fixtures/records/), so a record reeval
// wrote at any point since keeps loading in the CLI. Every entry's runs go into one history: the
// commands that read all of it (history, query) run once, through the CLI, and the
// per-run ones (show, compare, explain, the studio's run view) run in this process for every run, since a CLI start each
// would be most of the suite's time.
import assert from 'node:assert/strict'
import { cpSync, readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { describe, test } from 'node:test'
import { attach } from '../src/attach.ts'
import { compareCommand, showCommand } from '../src/commands.ts'
import { loadConfig } from '../src/config.ts'
import { explainCommand } from '../src/explain/command.ts'
import { applyRegrades, readRegrades } from '../src/history/regrades.ts'
import type { RunTrace } from '../src/history/trace.ts'
import type { RunRecord } from '../src/history/types.ts'
import { queryCommand } from '../src/query.ts'
import { countSecrets } from '../src/redact.ts'
import { createStudioApi } from '../src/studio/server.ts'
import type { ResolvedConfig } from '../src/types.ts'
import type { PairResponse, RunList } from '../src/view/api.ts'
import { studioPaths } from '../src/view/api.ts'
import { readableRecord } from '../src/view/record.ts'
import { type EvalDetail, joinRunReport, type RunReportIndex } from '../src/view/report/core.ts'
import { readableRunReport } from '../src/view/report/schema.ts'
import { project, runCli, tempDir } from './helpers.ts'
import { CORPUS_DIR, corpus, corpusEntries, HISTORY_DIR } from './support/corpus.ts'
import { traceProblems } from './support/trace.ts'

const entries = corpusEntries()

/** What the corpus as a whole has to hold, so every part of a record is read by some test. */
const REQUIRED = [
  'compare with lift',
  'eval with cases',
  'grader builtin',
  'grader code',
  'grader judge',
  'outcome fail',
  'outcome infra_error',
  'outcome skipped',
  'saved explanation',
  'trajectory',
  'diff',
]

function covers(record: RunRecord, hasExplanation: boolean): string[] {
  const out = new Set<string>()
  const trials = record.evals.flatMap((e) => e.trials)
  if (record.evals.some((e) => e.cells.some((c) => c.lift))) out.add('compare with lift')
  if (record.evals.some((e) => e.lifts?.length)) out.add('eval with cases')
  for (const a of trials) {
    for (const g of a.grades ?? []) out.add(`grader ${g.kind}`)
    out.add(`outcome ${a.outcome}`)
    if (a.finalState.files.trajectory) out.add('trajectory')
    if (a.finalState.files.diff) out.add('diff')
  }
  for (const e of record.evals) {
    out.add(`outcome ${e.outcome}`)
    if (e.todo) out.add('todo')
  }
  out.add(`status ${record.status}`)
  for (const h of record.stack.harnesses) out.add(`harness ${h.harness}`)
  if (hasExplanation) out.add('saved explanation')
  return [...out]
}

const ALL_IDS = entries.flatMap((e) => e.runs.map((r) => r.runId)).sort()

/** Rows `reeval show` prints for every run, whatever reeval wrote it. */
const STATE_ROWS = [
  'Executed at',
  'Lockfiles',
  'Images',
  'Agents',
  'Environments',
  'Judge',
  'Context',
  'Packages',
  'reeval',
  'Runner',
]

type QuerySchema = Array<{ name: string; type: 'table' | 'view' }>
type Out = (s: string) => void
const statement = (s: QuerySchema[number]) =>
  s.type === 'view' ? s.name : `select * from ${s.name}`

/** Output no reader may print, whatever the record's age. */
function clean(where: string, stdout: string, stderr: string) {
  assert.doesNotMatch(stderr, /warning: skipped|TypeError|Cannot read prop/, `${where}\n${stderr}`)
  assert.doesNotMatch(
    stdout,
    /\bundefined\b|\bNaN\b|\[object Object\]|Invalid Date/,
    `${where}\n${stdout}`,
  )
}

/**
 * Runs a command in this process and returns its stdout, after checking it printed nothing odd.
 * The readers that skip an unreadable file warn on `process.stderr`, not on `err`, so that's
 * captured too.
 */
async function capture(
  command: (out: Out, err: Out) => Promise<number>,
  where = 'reeval',
  codes = [0],
): Promise<string> {
  let stdout = ''
  let stderr = ''
  const write = process.stderr.write
  process.stderr.write = ((chunk: string | Uint8Array) => {
    stderr += String(chunk)
    return true
  }) as typeof process.stderr.write
  let code: number
  try {
    code = await command(
      (text) => (stdout += `${text}\n`),
      (text) => (stderr += `${text}\n`),
    )
  } finally {
    process.stderr.write = write
  }
  clean(where, stdout, stderr)
  assert.ok(codes.includes(code), `${where} exited ${code}\n${stdout}${stderr}`)
  return stdout
}

/**
 * One project whose history holds every entry's runs, so each reader that reads the whole history
 * (`history`, `query`) reads every run at once, across every reeval that wrote one.
 */
async function mergedProject(name: string) {
  const p = await project(name, { 'reeval.config.ts': CONFIG })
  for (const e of entries)
    cpSync(join(e.dir, HISTORY_DIR), join(p.dir, HISTORY_DIR), { recursive: true })
  return p
}

/**
 * The merged history for the readers this process runs. It's a copy of its own: this process's
 * build id differs from dist's, and the history cache each keeps is keyed on it.
 */
let shared: Promise<{ config: ResolvedConfig }> | undefined
const inProcess = () =>
  (shared ??= mergedProject('corpus-in-process').then(async (p) => ({
    config: await loadConfig(join(p.dir, 'reeval.config.ts'), 'show'),
  })))

/** The corpus's own config: the fake harness, and an explanation model for `reeval explain`. */
const CONFIG = `import { defineConfig, defineEnvironment } from 'reeval'
import { fakeAgent } from 'reeval/agent'
import { fakeExplain } from 'reeval/judge'
import { fakeSandbox } from 'reeval/sandbox'

export default defineConfig({
  agents: fakeAgent(),
  environment: defineEnvironment('fake', { sandbox: fakeSandbox() }),
  explain: {
    model: fakeExplain({
      output: () => ({
        tldr: 'corpus',
        whatHappened: [],
        results: [],
        why: [],
        anomalies: [],
        actions: [],
        confidence: { overall: 'low', why: 'corpus' },
      }),
    }),
  },
})
`

describe('the record corpus', { concurrency: 4 }, () => {
  test('holds every kind of run the record can describe', () => {
    const found = new Set(
      entries.flatMap((e) =>
        e.runs.flatMap((r) =>
          covers(readableRecord(structuredClone(r.raw) as never), r.analyses > 0),
        ),
      ),
    )
    const missing = REQUIRED.filter((k) => !found.has(k))
    assert.deepEqual(missing, [], 'add a corpus entry that has them (scripts/corpus/add.ts)')
  })

  test('holds nothing that looks like a key', () => {
    // Beyond reeval's own token shapes: Cursor's API keys.
    const CURSOR_KEY = /\b(?:crsr_[A-Za-z0-9]{20,}|key_[0-9a-f]{32,})/g
    const hits: string[] = []
    const walk = (dir: string) => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, e.name)
        if (e.isDirectory()) walk(path)
        else {
          const text = readFileSync(path, 'utf8')
          const n = countSecrets(text, {}) + (text.match(CURSOR_KEY)?.length ?? 0)
          if (n) hits.push(`${relative(CORPUS_DIR, path)}: ${n}`)
        }
      }
    }
    walk(CORPUS_DIR)
    assert.deepEqual(hits, [])
  })

  test("every run's event stream replays in reeval attach, ending with its exit code", async () => {
    const { eventStreams } = corpus()
    assert.ok(eventStreams.length > 0)
    for (const file of eventStreams) {
      const lines = readFileSync(file, 'utf8').trim().split('\n')
      const exit = JSON.parse(lines.at(-1) as string) as { type: string; code: number }
      assert.equal(exit.type, 'exit', relative(CORPUS_DIR, file))
      for (const mode of ['plain', 'agent'] as const) {
        let text = ''
        const code = await attach({
          source: file,
          out: { write: (chunk: string) => (text += chunk) },
          output: () => ({
            mode,
            statusLine: false,
            logOrder: 'stream',
            logPrefix: 'task',
            outputLogs: 'full',
            color: false,
            githubActions: false,
            heartbeatMs: 0,
            interactive: false,
          }),
        })
        assert.equal(code, exit.code, `${relative(CORPUS_DIR, file)} (${mode})`)
        assert.match(text, /Run: /)
      }
    }
  })

  test('every CLI command reads the merged history', async () => {
    const p = await mergedProject('corpus-cli')
    const ok = async (args: string[], codes = [0]) => {
      const r = await runCli(p.dir, args, { timeoutMs: 120_000 })
      clean(`reeval ${args.join(' ')}`, r.stdout, r.stderr)
      assert.ok(
        codes.includes(r.code as number),
        `reeval ${args.join(' ')}\n${r.stdout}${r.stderr}`,
      )
      return r.stdout
    }
    const listed = JSON.parse(
      await ok(['history', '--json', '--all', '--limit', String(ALL_IDS.length)]),
    ) as {
      runs: Array<{ runId: string }>
    }
    assert.deepEqual(
      listed.runs.map((r) => r.runId).sort(),
      ALL_IDS,
      'reeval history lists every run',
    )
    await ok(['history'])
    // The per-run readers run in this process below; here each runs once through the CLI, on the
    // oldest run and on the newest.
    for (const id of [ALL_IDS[0], ALL_IDS.at(-1)] as string[]) {
      await ok(['show', id])
      await ok(['show', id, '--md'])
      await ok(['show', id, '--json'])
      await ok(['show', id, '--trace'])
      readFileSync(join(p.dir, '.reeval/traces', `${id}.json`))
      await ok(['diff', id], [0, 1])
      await ok(['explain', id, '--dry-run'])
    }
    await ok(['diff', ALL_IDS[0] as string, ALL_IDS.at(-1) as string, '--md'], [0, 1])
    const schema = JSON.parse(await ok(['query', '--schema', '--json'])) as QuerySchema
    for (const type of ['view', 'table']) {
      const q = statement(schema.find((s) => s.type === type) as QuerySchema[number])
      await ok(['query', q])
      await ok(['query', q, '--json'])
    }
    await ok(['query', '--rebuild', 'select count(*) as n from runs'])
  })

  // One at a time: a history sync holds SQLite's write lock across awaits, and a second sync in
  // the same process waits for it synchronously, so the first never gets to finish.
  describe('in this process', { concurrency: 1 }, () => {
    test("the studio serves every run's report, an index and every eval's detail", async () => {
      const { config } = await inProcess()
      const api = createStudioApi({
        source: { root: config.root, historyDir: config.history.dir, scratch: true },
        reeval: 'test',
        project: 'corpus',
        origin: 'https://studio.example',
        pairingToken: 'corpus-pairing-token',
        hosts: [],
        focus: null,
      })
      const pair = await api.request(`http://x${studioPaths.pair()}`, {
        method: 'POST',
        body: JSON.stringify({ token: 'corpus-pairing-token' }),
      })
      const { session } = (await pair.json()) as PairResponse
      const get = async <T>(path: string) => {
        const res = await api.request(`http://x${path}`, {
          headers: { authorization: `Bearer ${session}` },
        })
        assert.equal(res.status, 200, `${path}: ${await res.clone().text()}`)
        return (await res.json()) as T
      }
      const runs = await get<RunList>(`${studioPaths.runs()}?limit=100`)
      assert.ok(runs.items.length > 0)
      for (const id of ALL_IDS) {
        const index = await get<RunReportIndex>(studioPaths.report(id))
        assert.equal(index.runId, id)
        const details: EvalDetail[] = []
        for (const e of index.evals) {
          const detail = await get<EvalDetail>(studioPaths.eval(id, e.id))
          assert.equal(detail.eval.id, e.id)
          details.push(detail)
        }
        const report = joinRunReport(index, details)
        assert.deepEqual(readableRunReport(report), report, id)
      }
    })

    test('every view and table of reeval query, in both formats, over the merged history', async () => {
      const { config } = await inProcess()
      const schema = JSON.parse(
        await capture((out, err) =>
          queryCommand({ config, flags: { schema: true, json: true }, out, err }, []),
        ),
      ) as QuerySchema
      for (const s of schema) {
        for (const json of [false, true]) {
          await capture(
            (out, err) => queryCommand({ config, flags: { json }, out, err }, [statement(s)]),
            `reeval query ${statement(s)}${json ? ' --json' : ''}`,
          )
        }
      }
    })

    for (const entry of entries) {
      test(`${entry.name}: every reader reads every run`, async () => {
        const { config } = await inProcess()
        const ids = entry.runs.map((r) => r.runId)
        const traces = tempDir(`corpus-traces-${entry.name}`)
        const run = (
          where: string,
          command: (out: Out, err: Out) => Promise<number>,
          codes?: number[],
        ) => capture(command, `${where} in ${entry.name}`, codes)
        for (const [i, r] of entry.runs.entries()) {
          const id = r.runId
          const vs = ids[i - 1] ?? 'none'
          const text = await run(`reeval show ${id}`, (out) =>
            showCommand({ config, flags: {}, out }, [id]),
          )
          for (const row of STATE_ROWS)
            assert.match(text, new RegExp(`\\n {2}${row} +\\S`), `${entry.name} ${id}: ${row}`)
          await run(`reeval show ${id} --md`, (out) =>
            showCommand({ config, flags: { md: true }, out }, [id]),
          )
          const shown = JSON.parse(
            await run(`reeval show ${id} --json`, (out) =>
              showCommand({ config, flags: { json: true }, out }, [id]),
            ),
          )
          assert.deepEqual(
            shown,
            applyRegrades(
              readableRecord(structuredClone(r.raw) as never),
              readRegrades(r.file.slice(0, -'.json'.length)),
            ),
          )
          const traceFile = join(traces, `${id}.json`)
          await run(`reeval show ${id} --trace`, (out) =>
            showCommand({ config, flags: { trace: true, out: traceFile }, out }, [id]),
          )
          const traceText = readFileSync(traceFile, 'utf8')
          assert.deepEqual(traceProblems(JSON.parse(traceText) as RunTrace), [], `${id}: trace`)
          assert.equal(countSecrets(traceText, {}), 0, `${entry.name} ${id}: trace secrets`)
          await run(
            `reeval diff ${id}`,
            (out) => compareCommand({ config, flags: {}, out }, [id]),
            [0, 1],
          )
          await run(`reeval explain ${id} --dry-run --vs ${vs}`, (out, err) =>
            explainCommand({ config, flags: { 'dry-run': true, vs }, out, err }, [id]),
          )
          if (r.analyses)
            assert.match(
              await run(`reeval explain ${id} --json --vs ${vs}`, (out, err) =>
                explainCommand({ config, flags: { json: true, vs }, out, err }, [id]),
              ),
              /"kind": "reeval-explain"/,
            )
        }
        for (const [i, id] of ids.entries()) {
          if (i === 0) continue
          for (const flags of [{}, { json: true }, { md: true }]) {
            await run(
              `reeval diff ${ids[i - 1]} ${id} ${JSON.stringify(flags)}`,
              (out) => compareCommand({ config, flags, out }, [ids[i - 1] as string, id]),
              [0, 1],
            )
          }
        }
      })
    }
  })
})
