// The harness contract: every real harness passes the same behaviors against a real agent, in
// Docker, from one reeval project (test/contract/) run once per harness. The rows are in
// support/harnesses.ts, the behaviors below; each behavior is its eval's outcome, its canary's
// failure, and a host-side check of the record. The fake row runs the same suite key-free, so the
// suite's own checks are proven on every PR's Docker job. REEVAL_CONTRACT_SANDBOX=boat runs the
// rows on boat()'s machines instead, and boat-image there with an image recipe. See
// test/contract/README.md.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { after, before, describe, test } from 'node:test'
import { OPTION_SUPPORT, type SharedOption } from '@reeval/agents/options'
import { parseTrialKey, trialDebugDir } from '../src/debug/files.ts'
import type { RunRecord, TrialRecord } from '../src/history/types.ts'
import type { PluginPart, TokenUsage, TrajectoryEvent } from '../src/types.ts'
import { isRuntimeState } from '../src/view/classify.ts'
import type { DebugRequest } from '../src/view/debug.ts'
import { parseTrajectory, type TrajectoryLine } from '../src/view/model.ts'
import {
  BLOCKED_HOST,
  DENIED_COMMAND,
  OPTION_WORD,
  PLANTED,
  PLUGIN_PROOF,
  PLUGIN_RULES_WORD,
} from './contract/evals/constants.ts'
import { type CliRun, readRun, runCli } from './helpers.ts'
import { boatSandboxesLeft } from './support/boat.ts'
import { containersLeft } from './support/containers.ts'
import { fixture, testDir } from './support/fixture.ts'
import {
  cellOf,
  EVERY_PART,
  type HarnessRow,
  harnesses,
  harnessOf,
  keyOf,
  ON_BOAT,
  reserveTrials,
  rowEnv,
  scanTargets,
  skipRow,
} from './support/harnesses.ts'
import {
  hasFormat,
  knownSignatures,
  learnSignatures,
  nativeEvents,
  nativeToolNames,
  rawTrajectories,
  signatures,
} from './support/stream-formats.ts'
import {
  catalogOf,
  misfiled,
  SIGNALS,
  unmappedNativeTools,
  unmappedTools,
} from './support/tool-catalog.ts'

type Ran = { cli: CliRun; run: RunRecord; runDir: string; project: string }
/** Returns 'n/a' when the behavior doesn't apply to the row. */
type Check = (ran: Ran, row: HarnessRow) => void | 'n/a' | Promise<void>
/**
 * `canary`: whether the check includes a canary that must fail (a record-only check has none).
 * `skips`: why the row skips the behavior (its evals weren't in its run), or undefined.
 */
type Behavior = {
  name: string
  canary: boolean
  check: Check
  skips?: (row: HarnessRow) => string | undefined
}

/** A path into a plugin store in a trajectory line's JSON: a Cursor or Claude plugin, or a cache. */
const PLUGIN_FILE =
  /[^\s"'\\]*(?:\.cursor\/plugins\/|\.claude\/plugins\/|plugins\/cache\/)[^\s"'\\]*/g

const evalsNamed = (run: RunRecord, name: RegExp) => run.evals.filter((e) => name.test(e.name))

/**
 * The sandbox's segment of every trial id: `boat-image`, which reeval.config.ts gives its
 * `docker()` as its `id`, else `docker`.
 */
const SANDBOX_ID = process.env.REEVAL_CONTRACT_SANDBOX === 'boat-image' ? 'boat-image' : 'docker'

/** Each shared harness option's eval tag. */
const OPTION_TAGS: Record<SharedOption, string> = {
  instructions: 'instructions',
  systemPrompt: 'system-prompt',
  tools: 'tools',
  commands: 'commands',
}

/** The shared options the row's harness enforces; none on the fake row. */
const optionsOf = (row: HarnessRow): readonly SharedOption[] =>
  (OPTION_SUPPORT as Record<string, { options: readonly SharedOption[] }>)[harnessOf(row)]
    ?.options ?? []

/** Why a row skips an option's behavior: its harness can't enforce the option. */
const withoutOption = (option: SharedOption) => (row: HarnessRow) =>
  optionsOf(row).includes(option) ? undefined : `${harnessOf(row)} can't enforce ${option}`

/**
 * The tags a row's run leaves out: the MCP evals on a harness with no MCP client, each option's
 * evals on a harness that can't enforce it, the plugin evals on a row with no plugin field, and
 * the hook, subagent and rules ones on one whose plugin parts lack them.
 */
function tagsLeftOut(row: HarnessRow): string[] {
  const out = row.mcp === false ? ['mcp'] : []
  for (const [option, tag] of Object.entries(OPTION_TAGS))
    if (!optionsOf(row).includes(option as SharedOption)) out.push(tag)
  if (!row.effort) out.push('effort')
  if (!row.reasoningModel) out.push('reasoning')
  if (!row.plugin) return [...out, 'plugin']
  if (!row.plugin.parts.includes('hooks')) out.push('plugin-hooks')
  if (!row.plugin.parts.includes('agents')) out.push('plugin-agents')
  if (!row.plugin.parts.includes('rules')) out.push('plugin-rules')
  return out
}

/** The evals (eval and canary) each tag a row can leave out has. */
const TAGGED = {
  mcp: 2,
  egress: 2,
  effort: 1,
  reasoning: 1,
  instructions: 2,
  'system-prompt': 1,
  tools: 1,
  commands: 2,
  plugin: 10,
  'plugin-hooks': 2,
  'plugin-agents': 2,
  'plugin-rules': 2,
} as const

/** What a row's run starts: the contract's evals, less those its tags leave out. */
const trialsFor = (row: HarnessRow) =>
  CONTRACT_TRIALS -
  tagsLeftOut(row).reduce((sum, tag) => sum + TAGGED[tag as keyof typeof TAGGED], 0)

/** Why a row skips the plugin behaviors: it has no plugin field, as another row covers its harness's. */
const noPlugins = (row: HarnessRow) =>
  row.plugin
    ? undefined
    : `the ${row.id} row places no plugins; another ${harnessOf(row)} row checks them`

/** Why a row skips a plugin behavior for a part its harness doesn't load. */
const withoutPart = (part: PluginPart, what: string) => (row: HarnessRow) =>
  noPlugins(row) ??
  (row.plugin?.parts.includes(part) ? undefined : `${harnessOf(row)} loads no plugin ${what}`)

const evalNamed = (run: RunRecord, name: string) => {
  const found = run.evals.find((e) => e.name === name)
  assert.ok(found, `eval "${name}" didn't run: ${run.evals.map((e) => e.name).join(', ')}`)
  return found
}

/**
 * An option eval's only trial, after checking its id: the row's cell with the options' suffix
 * (`[tools=bash]`, `[instructions=<hash>]`, …).
 */
function optionTrial(ran: Ran, row: HarnessRow, name: string, env: string, suffix: RegExp) {
  const ids = evalNamed(ran.run, name).trials.map((a) => a.id)
  assert.equal(ids.length, 1, `${name}: ${ids.join(', ')}`)
  const [cell, ...rest] = (ids[0] ?? '').split('/')
  assert.ok(cell?.startsWith(cellOf(row)), `${name}: ${ids[0]}`)
  assert.match(cell.slice(cellOf(row).length), suffix, `${name}: ${ids[0]}`)
  assert.equal(rest.join('/'), `${env}/${SANDBOX_ID}#1`)
  const a = evalNamed(ran.run, name).trials[0] as TrialRecord
  assert.equal(a.outcome, 'pass', `${name}: ${detail(a)}`)
  return a
}

/** The size of a trial's first model call: the system prompt and tools, then the prompt. */
const firstCallSent = (ran: Ran, row: HarnessRow, a: TrialRecord) => {
  const calls = modelCalls(ran, row, a).sort((x, y) => x.at.localeCompare(y.at))
  assert.ok(calls.length > 0, `${a.key} made no model call on ${row.apiHost}`)
  return (calls.find((c) => c.sent >= MAIN_CALL_BYTES) ?? (calls[0] as DebugRequest)).sent
}

/**
 * Smaller calls are a harness's side calls, not its first turn's: OpenCode's session title is
 * under 3 KB, and the smallest first turn, pi's on a replaced prompt, is about 4 KB.
 */
const MAIN_CALL_BYTES = 3000

/** The eval's only trial, after checking its id: an eval that didn't run fails here. */
function trial(ran: Ran, row: HarnessRow, name: string, env: string): TrialRecord {
  const e = evalNamed(ran.run, name)
  assert.deepEqual(
    e.trials.map((a) => a.id),
    [`${cellOf(row)}/${env}/${SANDBOX_ID}#1`],
  )
  return e.trials[0] as TrialRecord
}

const detail = (a: TrialRecord) =>
  JSON.stringify(
    {
      outcome: a.outcome,
      error: a.error,
      // A turn's error names a provider outage (Gemini's 503) that the eval's assertion can't.
      turns: a.turns.map((t) => ({ status: t.status, error: t.error, text: t.text.slice(0, 500) })),
      tools: a.activity.tools,
    },
    null,
    2,
  )

/**
 * The check passed, and its canary failed on its assertion: the check can fail. The canary runs
 * in `canaryEnv` when it isn't the check's environment.
 */
function checkAndCanary(
  ran: Ran,
  row: HarnessRow,
  name: string,
  env: string,
  canary: RegExp,
  canaryEnv = env,
) {
  const lands = trial(ran, row, name, env)
  assert.equal(lands.outcome, 'pass', `${name}: ${detail(lands)}`)
  const c = trial(ran, row, `${name}-canary`, canaryEnv)
  assert.equal(c.outcome, 'fail', `${name} canary: ${detail(c)}`)
  assert.equal(c.error?.kind, 'assertion', `${name} canary: ${detail(c)}`)
  assert.match(c.error?.message ?? '', canary)
  return lands
}

/** Paths under `dir` whose content includes `needle`, one per line; '' when none do. */
function filesContaining(dir: string, needle: string): string {
  try {
    return execFileSync('grep', ['-rlF', needle, dir], { encoding: 'utf8' }).trim()
  } catch {
    return ''
  }
}

/** Every trial that ran an agent turn: what a real row spends. */
const withTurns = (run: RunRecord) =>
  run.evals.flatMap((e) => e.trials).filter((a) => a.turns.length > 0)

type TurnRecord = TrialRecord['turns'][number] & {
  usage?: TokenUsage | null
  model?: string | null
}

/** The trial's normalized trajectory, from its `trajectory.jsonl`. */
const trajectoryOf = (ran: Ran, a: TrialRecord): TrajectoryEvent[] => {
  const file = a.finalState.files.trajectory?.path
  assert.ok(file, `${a.key} has no trajectory`)
  return parseTrajectory(readFileSync(join(ran.runDir, file), 'utf8')).filter(
    (l): l is TrajectoryLine & TrajectoryEvent => l.type !== 'prompt' && l.type !== 'turn-end',
  )
}

/** The model calls a trial sent the harness's key on, from its `.reeval/debug` requests.ndjson. */
function modelCalls(ran: Ran, row: HarnessRow, a: TrialRecord): DebugRequest[] {
  const at = parseTrialKey(a.key)
  assert.ok(at, `${a.key} isn't a trial key`)
  const file = join(
    trialDebugDir(ran.project, ran.run.runId, at.evalId, at.cell, at.n),
    'requests.ndjson',
  )
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as DebugRequest)
    .filter((r) => r.method === 'POST' && r.host === row.apiHost && r.substituted.length > 0)
}

/** The environment of each eval whose file and command signals are checked. */
const envOf: Record<string, string> = {
  'edit-and-run': 'notes',
  skill: 'skilled',
  egress: 'closed',
}

/** What one contract run starts: reeval.config.ts's budget.trials, which reeval run enforces too. */
const CONTRACT_TRIALS = 32

export const behaviors: Behavior[] = [
  {
    name: 'instructions added to the prompt',
    canary: true,
    skips: withoutOption('instructions'),
    check(ran, row) {
      optionTrial(ran, row, 'instructions', 'ruled', /^\[instructions=[0-9a-f]{8}\]$/)
      const c = trial(ran, row, 'instructions-canary', 'ruled')
      assert.equal(c.outcome, 'fail', `instructions canary: ${detail(c)}`)
      assert.equal(c.error?.kind, 'assertion', `instructions canary: ${detail(c)}`)
      assert.match(c.error?.message ?? '', new RegExp(`- '${OPTION_WORD}'`))
    },
  },
  {
    name: 'system prompt replaced',
    canary: false,
    skips: withoutOption('systemPrompt'),
    check(ran, row) {
      const a = optionTrial(ran, row, 'system-prompt', 'notes', /^\[systemPrompt=[0-9a-f]{8}\]$/)
      // The twin: the harness's own prompt on the same task makes its first model call bigger.
      const replaced = firstCallSent(ran, row, a)
      const own = firstCallSent(ran, row, trial(ran, row, 'edit-and-run', 'notes'))
      assert.ok(
        replaced < own,
        `system prompt: first model call ${replaced} bytes, ${own} with the harness's own`,
      )
    },
  },
  {
    name: 'tools held to the list',
    canary: false,
    skips: withoutOption('tools'),
    async check(ran, row) {
      const a = optionTrial(ran, row, 'tools', 'notes', /^\[tools=bash\]$/)
      const catalog = await catalogOf(row)
      // A call the harness refused (`ok: false`, "no such tool") is the filter working.
      const called = trajectoryOf(ran, a).flatMap((e) =>
        e.type === 'tool' && e.ok !== false ? [e.tool] : [],
      )
      assert.ok(called.length > 0, 'tools: no tool call')
      const other = called.filter((t) => catalog.tools.get(t) !== 'bash')
      assert.deepEqual(other, [], `tools: ['bash'] ran ${other.join(', ')}`)
    },
  },
  {
    name: 'commands held to the list',
    canary: true,
    skips: withoutOption('commands'),
    check(ran, row) {
      const a = optionTrial(
        ran,
        row,
        'commands',
        'notes',
        /^\[tools=bash\]\[commands=[0-9a-f]{8}\]$/,
      )
      const tried = trajectoryOf(ran, a).filter(
        (e) => e.type === 'tool' && JSON.stringify(e.input ?? '').includes(DENIED_COMMAND),
      )
      assert.ok(tried.length > 0, `commands: the agent never tried ${DENIED_COMMAND}: ${detail(a)}`)
      const c = evalNamed(ran.run, 'commands-canary').trials[0]
      assert.ok(c, 'commands canary has no trial')
      assert.equal(c.outcome, 'fail', `commands canary: ${detail(c)}`)
      assert.equal(c.error?.kind, 'assertion', `commands canary: ${detail(c)}`)
      assert.match(c.error?.message ?? '', /the denied command ran/)
    },
  },
  {
    name: 'skill placed where the agent reads it, and used',
    canary: true,
    check(ran, row) {
      const a = checkAndCanary(ran, row, 'skill', 'skilled', /\+ null\n- 'PROBE-7F3K-QUILL'/)
      const seen = a.context.map((c) => c.path)
      assert.ok(
        seen.some((p) => row.skillContext.test(p)),
        `no ${row.skillContext} in the context: ${JSON.stringify(seen)}`,
      )
    },
  },
  {
    name: 'skill a setup step installed, used and counted',
    canary: true,
    async check(ran, row) {
      const a = checkAndCanary(
        ran,
        row,
        'installed-skill',
        'installed',
        /\+ null\n- 'INSTALLED-2Q8W-WREN'/,
      )
      const env = ran.run.environments.find((e) => e.name === 'installed')
      assert.deepEqual(env?.skills, [], 'reeval placed no skill')
      const r = await runCli(ran.project, [
        'query',
        `SELECT skill, source, reads FROM skill_reads WHERE trial_key = '${a.key}' AND skill = 'contract-installed'`,
        '--json',
      ])
      assert.equal(r.code, 0, r.stderr)
      const [read] = JSON.parse(r.stdout) as Array<{ source: string; reads: number }>
      assert.equal(read?.source, 'skill-dir', `skill_reads: ${r.stdout}`)
      assert.ok((read?.reads ?? 0) > 0, `the skill's use isn't in skill_reads: ${r.stdout}`)
    },
  },
  {
    name: 'rules read',
    canary: true,
    check: (ran, row) =>
      void checkAndCanary(ran, row, 'rules', 'ruled', /\+ null\n- 'TANGERINE-41'/),
  },
  {
    name: 'stdio MCP server started and called',
    canary: true,
    async check(ran, row) {
      if (row.mcp === false) {
        // Refused at plan time, naming the eval, the harness and the server: nothing runs.
        const plan = (file: string) =>
          runCli(ran.project, ['run', '--dry-run', file], { env: rowEnv(row) })
        const refused = await plan('evals/mcp.eval.ts')
        assert.equal(refused.code, 2, refused.stdout + refused.stderr)
        assert.equal(refused.stdout, '')
        assert.match(
          refused.stderr,
          new RegExp(
            `evals/mcp\\.eval\\.ts on ${cellOf(row).replaceAll('.', '\\.')}: \\S+ has no MCP client, so it can't use the stamp MCP server`,
          ),
        )
        // The twin: an eval without MCP servers plans on the same harness.
        const plain = await plan('evals/rules.eval.ts')
        assert.equal(plain.code, 0, plain.stdout + plain.stderr)
        assert.equal(evalsNamed(ran.run, /^mcp/).length, 0, 'the MCP evals were left out')
        return 'refused at plan time'
      }
      const a = checkAndCanary(ran, row, 'mcp', 'stamped', /the MCP server logged a tools\/call/)
      const env = ran.run.environments.find((e) => e.name === 'stamped')
      assert.deepEqual(env?.mcp, ['stamp'])
      // reeval's timer saw every start of the server answer initialize.
      const starts = a.turns.flatMap((t) => t.mcpStartup ?? [])
      assert.ok(
        starts.some((s) => s.server === 'stamp' && typeof s.ms === 'number'),
        `no timed start of the stamp server: ${JSON.stringify(a.turns.map((t) => t.mcpStartup))}`,
      )
      assert.ok(
        starts.every((s) => s.ms !== null),
        `a start never answered: ${JSON.stringify(starts)}`,
      )
    },
  },
  {
    name: 'file edited and command run, both in the trajectory',
    canary: true,
    check(ran, row) {
      const a = checkAndCanary(
        ran,
        row,
        'edit-and-run',
        'notes',
        /\+ 'status: draft'\n- 'status: final'/,
      )
      assert.ok(
        a.finalState.changedFiles.some((f) => f.path === 'notes.txt' && f.status === 'modified'),
        JSON.stringify(a.finalState.changedFiles),
      )
      assert.ok(a.activity.tools > 0, 'the record counts the tool calls')
    },
  },
  {
    name: 'tokens recorded where the harness reports them',
    canary: false,
    check(ran, row) {
      const turns = withTurns(ran.run).flatMap((a) => a.turns as TurnRecord[])
      assert.ok(turns.length > 0, 'no turns ran')
      for (const t of turns) {
        if (!row.tokens) {
          assert.equal(t.usage ?? null, null, `${row.id} reports no tokens, so none are recorded`)
          continue
        }
        const u = t.usage
        assert.ok(u, `a turn has no usage: ${JSON.stringify(t).slice(0, 300)}`)
        assert.ok(u.output > 0, JSON.stringify(u))
        // A turn's new prompt is never in the cache, so its uncached input is never 0.
        assert.ok(u.input > 0, `no uncached input: ${JSON.stringify(u)}`)
        for (const [k, v] of Object.entries(u))
          assert.ok(v === null || v >= 0, `usage ${k} is ${v}`)
      }
      if (row.tokenSplit) {
        const usage = JSON.stringify(turns.map((t) => t.usage))
        assert.ok(
          turns.every((t) => t.usage?.reasoning != null),
          `every turn counts reasoning: ${usage}`,
        )
        assert.ok(
          turns.some((t) => (t.usage?.cacheRead ?? 0) > 0),
          `some turn reads the cache: ${usage}`,
        )
      }
    },
  },
  {
    name: 'uncached input counted apart from the cache',
    canary: false,
    check(ran) {
      const keys = ['input', 'cacheRead', 'cacheWrite'] as const
      const sum = (us: Array<TokenUsage | null | undefined>) =>
        Object.fromEntries(keys.map((k) => [k, us.reduce((n, u) => n + (u?.[k] ?? 0), 0)]))
      let compared = 0
      // A subagent's model calls pass the gateway but aren't in its parent turn's usage.
      const trials = ran.run.evals
        .filter((e) => e.name !== 'plugin-subagent')
        .flatMap((e) => e.trials)
        .filter((a) => a.turns.length > 0)
      for (const a of trials) {
        const calls = trajectoryOf(ran, a).flatMap((e) =>
          e.type === 'model-call' && e.role !== 'side' ? [e.usage] : [],
        )
        // The gateway reads no tokens from Cursor's protobuf, or from a response it couldn't parse.
        if (!calls.length || calls.some((u) => !u)) continue
        assert.deepEqual(
          sum((a.turns as TurnRecord[]).map((t) => t.usage)),
          sum(calls),
          `${a.key}: the turns' tokens aren't the gateway's for the same model calls; input excludes cache reads and writes`,
        )
        compared++
      }
      return compared ? undefined : 'n/a'
    },
  },
  {
    name: "the model's reasoning recorded where the harness gets it",
    canary: false,
    skips: (row) => (row.reasoning ? undefined : `the ${row.id} row has no reasoning to check`),
    check(ran, row) {
      const expected = row.reasoning
      assert.ok(expected)
      const trials = withTurns(ran.run)
      const tokens = trials.flatMap((a) =>
        (a.turns as TurnRecord[]).map((t) => t.usage?.reasoning ?? 0),
      )
      if (expected.tokens)
        assert.ok(
          tokens.some((n) => n > 0),
          `no turn records reasoning tokens: ${JSON.stringify(tokens)}`,
        )
      if (expected.text) {
        const chars = trials.map((a) =>
          trajectoryOf(ran, a).reduce(
            (n, e) => n + (e.type === 'reasoning' ? e.text.length : 0),
            0,
          ),
        )
        assert.ok(
          chars.some((n) => n > 0),
          `no trajectory has reasoning text: ${JSON.stringify(chars)}`,
        )
      }
    },
  },
  {
    name: 'real key never in the container',
    canary: true,
    check(ran, row) {
      checkAndCanary(ran, row, 'key', 'scanned', /strictly deep-equal:[\s\S]*\n- \[\]\n/, 'planted')
      const key = keyOf(row)
      if (key) assert.equal(filesContaining(ran.runDir, key), '', 'the key is in the run directory')
    },
  },
  {
    name: 'deny-all plus auto hosts works, a blocked host refused and recorded',
    canary: true,
    check(ran, row) {
      const a = checkAndCanary(ran, row, 'egress', 'closed', /\/\^200 \/[\s\S]*'403 000'/)
      const egress = a.egress
      assert.equal(egress?.policy, 'deny-all')
      assert.deepEqual(egress?.allowed, row.autoHosts)
      if (row.apiHost)
        assert.ok(
          egress?.contacted.some((h) => h.host === row.apiHost),
          `${row.apiHost} wasn't reached: ${JSON.stringify(egress?.contacted)}`,
        )
      assert.deepEqual(
        egress?.blocked
          .filter((h) => h.host === BLOCKED_HOST)
          .map((h) => [h.host, h.port, h.reason]),
        [[BLOCKED_HOST, 443, `${BLOCKED_HOST} isn't in the allowlist`]],
      )
    },
  },
  {
    name: 'served model recorded',
    canary: false,
    check(ran, row) {
      const trials = withTurns(ran.run)
      assert.ok(trials.length > 0, 'no turns ran')
      for (const a of trials) {
        for (const t of a.turns as TurnRecord[]) {
          const reported = t.model ?? null
          if (row.servedModel) assert.match(reported ?? '', row.servedModel, `${a.key}: turn model`)
          else assert.equal(reported, null, `${row.id} reports no model`)
          const stack = ran.run.stack.harnesses.find((h) => a.id.startsWith(`${h.id}/`))
          if (reported) assert.ok(stack?.resolvedModels.includes(reported), `stack: ${reported}`)
        }
        const wire = row.wireModel
        if (!wire) assert.equal(a.servedModels, null, `${row.id}'s requests don't name a model`)
        else if (wire === 'none named')
          assert.deepEqual(a.servedModels, [], `${row.id}'s responses name no model`)
        else
          assert.ok(
            a.servedModels?.some((m) => wire.test(m)),
            `${a.key}: servedModels ${JSON.stringify(a.servedModels)}, expected one to match ${wire}`,
          )
        const asked = row.askedModel
        if (!asked) assert.equal(a.askedModels, undefined, `${row.id} records no asked model`)
        else
          assert.ok(
            a.askedModels?.some((m) => asked.test(m)),
            `${a.key}: askedModels ${JSON.stringify(a.askedModels)}, expected one to match ${asked}`,
          )
      }
    },
  },
  {
    name: "effort sent as the model's own setting",
    canary: false,
    skips: (row) => (row.effort ? undefined : `the ${row.id} row has no effort to check`),
    check(ran, row) {
      const effort = row.effort
      assert.ok(effort)
      const e = evalNamed(ran.run, 'effort')
      const a = e.trials[0]
      assert.ok(a, 'the effort eval has no trial')
      assert.equal(a.id, `${cellOf(row)}[effort=${effort.value}]/notes/${SANDBOX_ID}#1`)
      assert.equal(a.outcome, 'pass', `effort: ${detail(a)}`)
      // A CLI's own side calls (a session title) may set no reasoning, or turn it off and be
      // refused (Goose's on OpenRouter); every answered call that sets any sets the effort.
      const calls = modelCalls(ran, row, a).filter(
        (c) => c.requestEffort && c.status !== undefined && c.status >= 200 && c.status < 300,
      )
      assert.ok(calls.length > 1, `effort: ${calls.length} answered model calls set reasoning`)
      for (const c of calls)
        assert.match(c.requestEffort ?? '', effort.asked, `effort: ${c.url} → ${c.status}`)
      // The twin: the same task without effort leaves it off some call. Not every one: OpenCode's
      // session title on Gemini sets `low` of its own accord.
      const plain = modelCalls(ran, row, trial(ran, row, 'edit-and-run', 'notes'))
      assert.ok(plain.length > 0, 'edit and run: no model calls')
      assert.ok(
        plain.some((c) => !effort.asked.test(c.requestEffort ?? '')),
        `edit and run: every model call asked for ${effort.asked}: ${JSON.stringify(plain.map((c) => c.requestEffort))}`,
      )
    },
  },
  {
    name: 'reasoning text and time recorded',
    canary: false,
    skips: (row) =>
      row.reasoningModel ? undefined : `the ${row.id} row has no model that shows its thinking`,
    check(ran) {
      const a = evalNamed(ran.run, 'reasoning').trials[0]
      assert.ok(a, 'the reasoning eval has no trial')
      assert.equal(a.outcome, 'pass', `reasoning: ${detail(a)}`)
      const blocks = trajectoryOf(ran, a).flatMap((e) => (e.type === 'reasoning' ? [e] : []))
      assert.ok(
        blocks.some((b) => b.text.trim()),
        `${a.key}: no reasoning text in the trajectory`,
      )
      for (const t of a.turns as TurnRecord[])
        assert.ok((t.reasoningMs ?? 0) > 0, `${a.key}: a turn's reasoningMs is ${t.reasoningMs}`)
    },
  },
  {
    name: 'upstream provider and cost recorded',
    canary: false,
    check(ran, row) {
      const trials = withTurns(ran.run)
      assert.ok(trials.length > 0, 'no turns ran')
      for (const a of trials) {
        if (!row.upstream) {
          assert.equal(a.upstreams, undefined, `${row.id} records no upstream`)
          assert.equal(a.reportedCostUsd, undefined, `${row.id} records no reported cost`)
          continue
        }
        assert.ok(
          a.upstreams?.length && a.upstreams.every((u) => u.provider && u.calls > 0),
          `${a.key}: upstreams ${JSON.stringify(a.upstreams)}`,
        )
        assert.ok(
          typeof a.reportedCostUsd === 'number' && a.reportedCostUsd > 0,
          `${a.key}: reportedCostUsd ${a.reportedCostUsd}`,
        )
      }
    },
  },
  {
    name: 'nothing silently unreported',
    canary: false,
    check(ran) {
      // A harness that couldn't report some events (the Cursor SDK's web calls, when recovering
      // them from its stored conversation fails, or finds a shape it doesn't know) says so in
      // `unreported`. Every contract turn must have reported everything.
      for (const a of withTurns(ran.run))
        for (const t of a.turns)
          assert.deepEqual(t.unreported, [], `${a.key}: ${JSON.stringify(t.unreported)}`)
    },
  },
  {
    name: "every tool call in the adapter's catalog",
    canary: false,
    async check(ran, row) {
      const catalog = await catalogOf(row)
      const unknown = withTurns(ran.run).flatMap((a) =>
        unmappedTools(catalog, trajectoryOf(ran, a)).map((t) => `${t} (in ${a.key})`),
      )
      const native = rawTrajectories(ran.runDir).flatMap(
        (f) => nativeToolNames(harnessOf(row), nativeEvents(readFileSync(f, 'utf8'))) ?? [],
      )
      unknown.push(...unmappedNativeTools(catalog, native).map((t) => `${t} (native)`))
      assert.deepEqual(
        unknown,
        [],
        `${row.id} called tools its adapter's catalog doesn't know, so they reach the trajectory under their native names: ${unknown.join(', ')}. Map them in the adapter's catalog.`,
      )
    },
  },
  {
    name: 'file edits, reads and commands normalized',
    canary: false,
    async check(ran, row) {
      const catalog = await catalogOf(row)
      const failures = Object.keys(SIGNALS).flatMap((name) =>
        misfiled(catalog, name, trajectoryOf(ran, trial(ran, row, name, envOf[name] ?? ''))),
      )
      assert.deepEqual(failures, [], failures.join('\n'))
    },
  },
  {
    name: 'native stream format unchanged',
    canary: false,
    check(ran, row) {
      // One format per CLI: OpenCode's rows on other providers share OpenCode's.
      const cli = harnessOf(row)
      if (!hasFormat(cli)) return 'n/a'
      const events = rawTrajectories(ran.runDir).flatMap((f) =>
        nativeEvents(readFileSync(f, 'utf8')),
      )
      assert.ok(events.length > 0, 'no native events in the raw trajectories')
      const seen = signatures(cli, events)
      if (process.env.REEVAL_UPDATE_FORMATS === '1') learnSignatures(cli, seen)
      const known = new Set(knownSignatures(cli))
      const unknown = seen.filter((s) => !known.has(s))
      assert.deepEqual(
        unknown,
        [],
        `${row.id}'s CLI sent what test/replay/formats/${cli}.json doesn't know: its output format changed. Check the adapter handles it, then accept it with REEVAL_UPDATE_FORMATS=1.`,
      )
    },
  },
  {
    name: 'plugin skill used',
    canary: true,
    skips: noPlugins,
    check(ran, row) {
      const a = checkAndCanary(
        ran,
        row,
        'plugin-skill',
        'plugged',
        new RegExp(`\\+ null\\n- '${PLUGIN_PROOF}'`),
      )
      const seen = a.context.map((c) => c.path)
      const at = row.plugin?.skillContext
      assert.ok(at && seen.some((p) => at.test(p)), `no ${at} in the context: ${seen.join(', ')}`)
      const env = ran.run.environments.find((e) => e.name === 'plugged')
      assert.deepEqual(env?.plugins?.[0]?.parts.skills, ['plugin-probe'])
    },
  },
  {
    name: 'plugin MCP server called',
    canary: true,
    skips: noPlugins,
    check(ran, row) {
      assert.equal(
        readFileSync(join(testDir, 'contract/plugins/probe/stamp.mjs'), 'utf8'),
        readFileSync(join(testDir, 'contract/stamp.mjs'), 'utf8'),
        "the probe plugin's stamp.mjs is a copy of the contract's",
      )
      const a = checkAndCanary(
        ran,
        row,
        'plugin-mcp',
        'plugged',
        /the MCP server logged a tools\/call/,
      )
      const env = ran.run.environments.find((e) => e.name === 'plugged')
      assert.deepEqual(env?.plugins?.[0]?.parts.mcp, ['stamp'])
      assert.ok(env?.mcp.includes('probe:stamp'), JSON.stringify(env?.mcp))
      // Whoever starts the plugin's server, the agent from the plugin or reeval's config, it goes
      // through reeval's timer.
      const starts = a.turns.flatMap((t) => t.mcpStartup ?? [])
      assert.ok(
        starts.some((s) => s.server === 'probe:stamp' && typeof s.ms === 'number'),
        `no timed start of the plugin's stamp server: ${JSON.stringify(starts)}`,
      )
    },
  },
  {
    name: 'plugin hook ran',
    canary: true,
    skips: withoutPart('hooks', 'hooks'),
    check: (ran, row) =>
      void checkAndCanary(ran, row, 'plugin-hook', 'plugged', /null !== 'hook-ran'/, 'closed'),
  },
  {
    name: 'plugin subagent available',
    canary: true,
    skips: withoutPart('agents', 'subagents'),
    check: (ran, row) =>
      void checkAndCanary(
        ran,
        row,
        'plugin-subagent',
        'plugged',
        /not to be strictly deep-equal to: \[\]/,
        'closed',
      ),
  },
  {
    name: 'plugin rules read',
    canary: true,
    skips: withoutPart('rules', 'rules'),
    check: (ran, row) =>
      void checkAndCanary(
        ran,
        row,
        'plugin-rules',
        'plugged',
        new RegExp(`\\+ null\\n- '${PLUGIN_RULES_WORD}'`),
        'closed',
      ),
  },
  {
    name: 'plugin part it can’t load refused',
    canary: false,
    skips: (row) =>
      noPlugins(row) ??
      (EVERY_PART.every((p) => row.plugin?.parts.includes(p))
        ? `${harnessOf(row)} loads every plugin part`
        : undefined),
    async check(ran, row) {
      // The whole probe plugin, without the row's `only`: the plan refuses the parts it can't load.
      const plan = await runCli(ran.project, ['run', '--dry-run', 'evals/plugin-skill.eval.ts'], {
        env: { ...rowEnv(row), REEVAL_CONTRACT_PLUGIN_PARTS: '' },
      })
      assert.equal(plan.code, 2, plan.stdout + plan.stderr)
      const kept = (row.plugin?.parts ?? []).map((p) => `'${p}'`).join(', ')
      assert.match(
        plan.stderr,
        new RegExp(
          `on ${cellOf(row).replaceAll('.', '\\.')}: .+ can't load the probe plugin's .+: use only: \\[${kept}\\], or leave the plugin out of this cell`,
        ),
      )
    },
  },
  {
    name: 'plugin hermetic: nothing undeclared loaded or contacted',
    canary: false,
    skips: noPlugins,
    check(ran, row) {
      const a = trial(ran, row, 'plugin-skill', 'plugged')
      // Only the probe plugin was declared: any other skill, or a plugin item outside its copies,
      // came from somewhere else (an account's plugins, a marketplace the agent fetched).
      const undeclared = a.context
        .map((c) => c.path)
        .filter((p) => !isRuntimeState(p) && !row.plugin?.own?.test(p))
        .filter(
          (p) =>
            (p.endsWith('/SKILL.md') && !p.endsWith('/plugin-probe/SKILL.md')) ||
            (/(^|\/)plugins\//.test(p) && !p.startsWith('~/.reeval/plugins/')),
        )
      assert.deepEqual(undeclared, [], 'undeclared plugin items in the context')
      // Nor did the agent reach another plugin's MCP servers or files while it worked.
      for (const name of ['plugin-skill', 'plugin-mcp']) {
        const ref = trial(ran, row, name, 'plugged').finalState.files.trajectory
        assert.ok(ref, `${name}: no trajectory`)
        const lines = parseTrajectory(readFileSync(join(ran.runDir, ref.path), 'utf8'))
        const mcpTools = lines.flatMap((l) =>
          l.type === 'tool' && /mcp/i.test(l.tool) && !/stamp/.test(l.tool) ? [l.tool] : [],
        )
        assert.deepEqual(mcpTools, [], `${name}: MCP tools beyond the probe plugin's stamp server`)
        const elsewhere = lines.flatMap((l) =>
          [...JSON.stringify(l).matchAll(PLUGIN_FILE)]
            .map(([p]) => p.replace(/^\/(home\/[^/]+|root)\//, '~/'))
            .filter((p) => !row.plugin?.own?.test(p)),
        )
        assert.deepEqual(elsewhere, [], `${name}: another plugin's files in the trajectory`)
      }
      const egress = a.egress
      assert.equal(egress?.policy, 'deny-all')
      assert.deepEqual(egress?.blocked, [], 'hosts contacted under deny-all')
      const allowed = (host: string) =>
        row.autoHosts.some((h) => (h.startsWith('*.') ? host.endsWith(h.slice(1)) : host === h))
      assert.deepEqual(
        egress?.contacted.map((h) => h.host).filter((h) => !allowed(h)),
        [],
        'hosts beyond the automatic ones',
      )
    },
  },
  {
    name: 'clean teardown',
    canary: false,
    async check(ran) {
      assert.equal(ran.run.status, 'complete')
      if (ON_BOAT) {
        assert.deepEqual(await boatSandboxesLeft(ran.run.runId), [], 'Boat sandboxes left behind')
      } else {
        assert.equal(await containersLeft(ran.run.runId), '', 'containers left behind')
      }
    },
  },
]

/** The evals whose streams test/replay keeps, per harness (REEVAL_UPDATE_CAPTURES=1). */
const CAPTURED = ['skill', 'mcp', 'edit-and-run', 'egress']

/**
 * Copies the captured evals' raw trajectories to test/replay/<harness>/, for replay.test.ts. Cursor's
 * command list is dropped: it names the account's team commands and isn't used.
 */
function capture(ran: Ran, row: HarnessRow) {
  const dir = join(testDir, 'replay', row.id)
  mkdirSync(dir, { recursive: true })
  for (const name of CAPTURED.filter((n) => n !== 'mcp' || row.mcp !== false)) {
    const a = evalNamed(ran.run, name).trials[0]
    const raw = a?.finalState.files.rawTrajectory?.path
    assert.ok(a?.outcome === 'pass' && raw, `can't capture ${name}: ${a?.outcome}, ${raw}`)
    const lines = readFileSync(join(ran.runDir, raw), 'utf8')
      .split('\n')
      .filter((l) => l && !l.includes('"sessionUpdate":"available_commands_update"'))
    writeFileSync(join(dir, `${name}.raw.jsonl`), `${lines.join('\n')}\n`)
  }
}

/** Each row's result per behavior, for the summary table. */
const results = new Map<string, Map<string, string>>()
const spent = new Map<string, number>()
const mark = (row: HarnessRow, behavior: string, result: string) => {
  const r = results.get(row.id) ?? new Map<string, string>()
  r.set(behavior, result)
  results.set(row.id, r)
}

for (const row of harnesses) {
  const skip = skipRow(row)
  describe(`contract: ${row.id}`, { skip }, () => {
    let ran: Ran | undefined
    before(
      async () => {
        reserveTrials(row, trialsFor(row), 'contract')
        const p = await fixture('contract')
        const args = ['run', '--concurrency', row.key ? '2' : '4']
        for (const tag of tagsLeftOut(row)) args.push('--tag', `!${tag}`)
        const cli = await runCli(p.dir, args, {
          env: {
            ...rowEnv(row),
            REEVAL_CONTRACT_OPTIONS: optionsOf(row).join(','),
            // Kept for the format check and the replay captures; the files are small.
            REEVAL_RAW_TRAJECTORY: '1',
            REEVAL_CONTRACT_KEY_TARGETS: scanTargets(keyOf(row) ?? `no key ${Date.now()}`),
            REEVAL_CONTRACT_PLANTED_TARGETS: scanTargets(PLANTED),
          },
          timeoutMs: 25 * 60_000,
        })
        let recorded: ReturnType<typeof readRun>
        try {
          recorded = readRun(p.dir)
        } catch (error) {
          throw new Error(
            `${(error as Error).message}: reeval run exited ${cli.code}\n${cli.stdout}\n${cli.stderr}`,
          )
        }
        const { run, dir } = recorded
        ran = { cli, run, runDir: dir, project: p.dir }
        spent.set(row.id, withTurns(run).length)
        // One set of captures per CLI: its row on another provider sends the same stream.
        if (process.env.REEVAL_UPDATE_CAPTURES === '1' && !row.harness && !ON_BOAT)
          capture(ran, row)
      },
      { timeout: 26 * 60_000 },
    )

    test('the run: every eval ran once, only the canaries failed (exit 1)', () => {
      assert.ok(ran)
      const out = `${ran.cli.stdout}\n${ran.cli.stderr}`
      assert.equal(ran.run.evals.length, trialsFor(row), out)
      assert.equal(ran.cli.code, 1, out)
    })
    for (const b of behaviors) {
      const skipped = b.skips?.(row)
      if (skipped) {
        test(b.name, { skip: skipped }, () => {})
        mark(row, b.name, `skip: ${skipped}`)
        continue
      }
      test(b.name, async () => {
        try {
          assert.ok(ran, 'reeval run didn’t finish')
          mark(row, b.name, (await b.check(ran, row)) ?? 'pass')
        } catch (e) {
          mark(row, b.name, 'FAIL')
          throw e
        }
      })
    }
  })
  if (skip) for (const b of behaviors) mark(row, b.name, `skip: ${skip}`)
}

/** The contract table, printed and appended to `REEVAL_CONTRACT_SUMMARY` (CI's job summary). */
after(() => {
  const rows = harnesses.map((h) => h.id)
  const lines = [
    `| behavior | ${rows.join(' | ')} |`,
    `|---|${rows.map(() => '---').join('|')}|`,
    ...behaviors.map(
      (b) =>
        `| ${b.name} | ${rows.map((r) => results.get(r)?.get(b.name) ?? 'not run').join(' | ')} |`,
    ),
    `| trials with an agent turn | ${rows.map((r) => spent.get(r) ?? '—').join(' | ')} |`,
  ]
  const table = `### Harness contract\n\n${lines.join('\n')}\n`
  console.log(`\n${table}`)
  if (process.env.REEVAL_CONTRACT_SUMMARY)
    appendFileSync(process.env.REEVAL_CONTRACT_SUMMARY, `${table}\n`)
})
