import { readFile, stat } from 'node:fs/promises'
import { join, posix } from 'node:path'
import type {
  AskedCall,
  AskedQuestion,
  AskedScreenshot,
  AskedTrialAnswer,
  SettledQuestions,
} from '../compare/questions.ts'
import { UNRECORDED_QUESTION_STATE } from '../compare/state.ts'
import type { EngineEval, EngineRun } from '../engine/node.ts'
import { NO_ENVIRONMENT } from '../environment.ts'
import { evalFile, sourcesPart } from '../eval-source.ts'
import { EXPORTERS } from '../exporters.ts'
import { AGENTS, isAgentKind } from '../harness/agents.ts'
import {
  effortFromModelLabel,
  harnessEffort,
  resolvedEffortOf,
  servedEffortOf,
} from '../harness/effort.ts'
import { evalSlug, recordFileName, sha256, trialId, trialKey } from '../ids.ts'
import { DEFAULT_THRESHOLD, judgeModelName } from '../judge/index.ts'
import { collapseDependencies, patchForJudge } from '../judge/patch.ts'
import { majorityOf, plannedSandboxes, trialsOf } from '../options.ts'
import type { RunPlan } from '../plan.ts'
import type { SandboxVersions } from '../preflight.ts'
import { redactJsonText, redactSecrets, redactSplitSecrets } from '../redact.ts'
import {
  isCompletedTrial,
  isKeptTrial,
  type LeftOut,
  previousTrial,
  readRetries,
} from '../resume.ts'
import { containsZero, liftInterval, round3 } from '../stats.ts'
import { formatDuration } from '../text.ts'
import type {
  Agent,
  Cell,
  DecisionRecord,
  DecisionUseSpend,
  EnvironmentRecord,
  EvalRecord,
  ExcludedPair,
  ExecResult,
  FamilyMeta,
  FileChange,
  KeptWorkspace,
  Observation,
  Outcome,
  QuestionCall,
  QuestionInput,
  QuestionScreenshot,
  ResolvedGate,
  ResolvedGateway,
  RunContext,
  Snapshot,
  TrajectoryEvent,
  TrialAnswer,
  TrialQuestionInput,
  WebEventType,
} from '../types.ts'
import { promptTokens, sumUsage } from '../usage.ts'
import { formatBytes } from '../view/debug.ts'
import {
  cellMetrics,
  cellOutcome,
  evaluateGates,
  gatePart,
  liftPassesMin,
  meanScores,
  passRateOf,
  scoresOf,
  targetCells,
} from '../view/gate.ts'
import { checkTries } from '../view/judgments.ts'
import { parseTrajectory } from '../view/model.ts'
import { isLockfile, splitPatch } from '../view/patch.ts'
import { SPANS_FILE } from '../view/spans.ts'
import { turnErrorKind } from '../view/turn-error.ts'
import { checkTallies, discrimination, foldCases, unfoldCases } from './cases.ts'
import { withCosts } from './cost.ts'
import { familiesOf, pooledMinLift, pooledPassRate } from './families.ts'
import { mergeOutcome } from './outcome.ts'
import { FINGERPRINT_SCOPE, judgeVersion, packageVersions, WORKTREE_PATCH_LIMIT } from './state.ts'
import {
  type CellRecord,
  type ContextFile,
  type Cost,
  type EvalEntry,
  type ExecLine,
  type ExportFormat,
  type FileRef,
  type FinalState,
  type FingerprintParts,
  type GitInfo,
  type JudgmentRecord,
  type Lift,
  RUN_WORKSPACE_LIMIT,
  type RunInvocation,
  type RunnerInfo,
  type RunRecord,
  type RunSummary,
  SCHEMA_VERSION,
  type Stack,
  type SubagentRecord,
  type TrialFiles,
  type TrialRecord,
  type TrialRetry,
  WORKSPACE_ARCHIVE,
  WORKSPACE_MANIFEST,
} from './types.ts'

/** Final messages are cut at this size in the record; `trajectory.jsonl` keeps them whole. */
const TURN_TEXT_LIMIT = 8 * 1024
const TURN_ERROR_LIMIT = 1024

/**
 * `text` masked when it's longer than `limit`, so a secret the cut would go through is masked
 * whole. Text that fits is masked when the record is written.
 */
const maskedOver = (text: string, limit: number) =>
  text.length > limit ? redactSecrets(text) : text

/** A turn's first error event, such as the provider's "Credit balance is too low". */
export function turnError(trajectory: TrajectoryEvent[] | undefined): string | null {
  const found = trajectory?.find((e) => e.type === 'error')
  if (found?.type !== 'error') return null
  const message = maskedOver(found.message.trim(), TURN_ERROR_LIMIT)
  return message.length > TURN_ERROR_LIMIT ? `${message.slice(0, TURN_ERROR_LIMIT)}…` : message
}

/** A turn's final message, cut at `TURN_TEXT_LIMIT`. */
export function turnText(text: string): string {
  const s = maskedOver(text, TURN_TEXT_LIMIT)
  return s.length > TURN_TEXT_LIMIT
    ? `${s.slice(0, TURN_TEXT_LIMIT)}… [reeval: truncated ${s.length} characters; the whole message is the turn's last text event in trajectory.jsonl]`
    : s
}

/** Tokens across every turn that reported them. */
function costOf(trials: TrialRecord[]): Cost {
  const usage = sumUsage(trials.map((a) => a.usage))
  if (!usage) {
    return { inputTokens: null, outputTokens: null, usage: null, source: 'unreported' }
  }
  return {
    inputTokens: promptTokens(usage),
    outputTokens: usage.output,
    usage,
    source: 'reported',
  }
}

/** A single tool output, check stream or file diff bigger than this keeps its head and tail. */
export const OUTPUT_CAP = 128 * 1024
const HEAD = 96 * 1024
const TAIL = 16 * 1024

export type AssembleInput = {
  ctx: RunContext
  engine: EngineRun
  startedAt: Date
  endedAt: Date
  interrupted: boolean
  /** `budget.duration` stopped new trials from starting. */
  budgetReached: boolean
  plan: RunPlan
  author: string
  /** A resumed interrupted/budget record, so completed trials keep their evidence. */
  previous?: RunRecord | null
  /** Artifact directory of `previous`, when it was moved aside into staging. */
  previousArtifacts?: string | null
  /**
   * Trials the run planned that a filtered resume left out: kept as they were, or as not run,
   * so a run with any not done stays incomplete.
   */
  leftOut?: readonly LeftOut[]
  reeval: string
  runtime: NonNullable<Stack['runtime']>
  /** What the evals are written in; a runner for another language gives its own. */
  language: NonNullable<Stack['language']>
  /** Name and version of the embedded test engine. */
  enginePackages: Record<string, string>
  sandbox: SandboxVersions
  git: GitInfo | null
  /** Uncommitted changes when the run started, saved as `worktree.patch`. */
  worktreePatch: Buffer | null
  lockfiles: RunRecord['dependencies']['lockfiles']
  runner: RunnerInfo
  /** Each eval's pairwise answers by eval id, and each trial's own answers by its key. */
  answers?: SettledQuestions
  invocation?: RunInvocation
  /**
   * `--retry-errors`, or a `--resume` that finishes one (`resume`), and when this process started
   * it: the record keeps the run's plan, git state and stack, and its duration is the run's plus
   * this process's. `began`: when the retry a resume finishes started, for one a kill stopped
   * before the record listed it in `retriedAt`.
   */
  retry?: { startedAt: Date; resume: boolean; began?: Date }
}

export type AssembledRun = {
  record: RunRecord
  /** Artifact files keyed by path inside the run's artifact directory. */
  artifacts: Map<string, Uint8Array>
  /**
   * Snapshots and kept workspaces to move into the run's artifact directory, by their path there,
   * from where they wait.
   */
  moves: Map<string, string>
  /** Kept workspaces a resume keeps, copied in by path from the run's previous directory. */
  copies: Map<string, string>
}

/** Keeps evidence readable without letting one `cat` of a lockfile dominate the record. */
export function capText(raw: string, cap = OUTPUT_CAP): string {
  const text = maskedOver(raw, cap)
  if (text.length <= cap) return text
  const omitted = text.length - HEAD - TAIL
  return `${text.slice(0, HEAD)}\n[reeval: truncated ${omitted} of ${text.length} characters, sha256 ${sha256(text)}]\n${text.slice(-TAIL)}`
}

const readRecord = async (path: string): Promise<EvalRecord | null> =>
  JSON.parse(await readFile(path, 'utf8').catch(() => 'null'))

/**
 * The harness as the measurement sees it: without the operational limits (`maxConcurrent`,
 * `startTimeout`), which don't change results, and without the route, which `gateway` holds.
 */
const withoutCaps = <
  T extends { maxConcurrent?: number; startTimeout?: unknown; gateway?: unknown },
>({
  maxConcurrent: _,
  startTimeout: __,
  gateway: ___,
  ...rest
}: T) => rest

const harnessModel = (h: Agent) => (h.harness === 'fake' ? null : (h.model ?? null))

/**
 * The agent's part of a fingerprint: its descriptor, less the operational limits, and less the
 * fake agent's `failWith`, its stand-in for an outage, which a retry of the trial outlives.
 */
export const harnessPart = (agent: Agent | undefined) => {
  if (!agent) return sha256('null')
  const { failWith: _, ...measured } = withoutCaps(agent) as typeof agent & {
    failWith?: string
  }
  return sha256(JSON.stringify(measured))
}

/** A cell fingerprint: the hash of its parts, so each part can be compared on its own. */
export const fingerprintOf = (parts: FingerprintParts) => sha256(JSON.stringify(parts))

/**
 * The per-trial minimum score (`minScore`), as a fingerprint part: it decides each trial's
 * outcome, which no gate re-scores. Omitted at the default `1`.
 */
export const thresholdPart = (minScore: number | undefined): Pick<FingerprintParts, 'threshold'> =>
  minScore === undefined || minScore === 1 ? {} : { threshold: String(minScore) }

/** The gateway's part of a fingerprint: none on `direct`, so a cell without a gateway keeps its fingerprint. */
export const gatewayPart = (
  gateway: ResolvedGateway | undefined,
): Pick<FingerprintParts, 'gateway'> =>
  gateway && gateway.name !== 'direct' ? { gateway: gateway.name } : {}

/** `<index>:<question hash>`, which follows one verdict across runs. */
export const judgmentKey = (index: number, question: string) =>
  `${index}:${sha256(question).slice(0, 12)}`

const JSON_FILE = /\.(?:json|jsonl|ndjson)$/

/** Collects artifact files, redacting before anything is hashed. */
export class Artifacts {
  readonly files = new Map<string, Uint8Array>()
  readonly moves = new Map<string, string>()
  /** Files copied in by path, never read into memory: a kept workspace a resume keeps. */
  readonly copies = new Map<string, string>()
  /** The kept workspaces' bytes so far, held to `RUN_WORKSPACE_LIMIT`. */
  workspaceBytes = 0

  /**
   * A snapshot at `source` placed at `path`, or null when it isn't there: its name and size are
   * already in the record, and its files are never masked again or read into memory.
   */
  async move(path: string, source: string): Promise<string | null> {
    if (!(await stat(source).catch(() => null))) return null
    this.moves.set(path, source)
    return path
  }

  /** JSON and JSON Lines files are masked inside their strings only, so they stay valid. */
  add(path: string, content: string): FileRef {
    const bytes = Buffer.from(
      JSON_FILE.test(path) ? redactJsonText(content) : redactSecrets(content),
    )
    this.files.set(path, bytes)
    return { path, sha256: sha256(bytes), bytes: bytes.length }
  }

  /** Binary artifacts (PNGs). Must not run `redactSecrets` — it would corrupt the bytes. */
  addBinary(path: string, content: Uint8Array): FileRef {
    const bytes = Buffer.from(content)
    this.files.set(path, bytes)
    return { path, sha256: sha256(bytes), bytes: bytes.length }
  }

  json(path: string, value: unknown): FileRef {
    return this.add(path, `${JSON.stringify(value, null, 2)}\n`)
  }
}

/** A screenshot with its trial's id resolved to the capture's path in the record. */
function screenshotRef(s: AskedScreenshot, byId: Map<string, TrialRecord>): QuestionScreenshot {
  if ('missing' in s) return s
  const { trial, ...shot } = s
  const ref = byId.get(trial)?.finalState.artifacts?.find((a) => a.name === s.name)
  return ref ? { ...shot, path: ref.path } : shot
}

/** The answer, with what its model was sent saved as `questions/<n>.json` beside the eval's trials. */
function withInput(e: EvalEntry, { n, answer, calls }: AskedQuestion, out: Artifacts) {
  if (!calls.length) return answer
  const byId = new Map(e.trials.map((a) => [a.id, a]))
  const call = ({ screenshots, ...rest }: AskedCall): QuestionCall => ({
    ...rest,
    ...(screenshots ? { screenshots: screenshots.map((s) => screenshotRef(s, byId)) } : {}),
  })
  const doc: QuestionInput = {
    question: answer.question,
    model: answer.model,
    stateOptions: answer.stateOptions ?? UNRECORDED_QUESTION_STATE,
    ...(answer.artifacts !== undefined ? { artifacts: answer.artifacts } : {}),
    calls: calls.map(call),
  }
  return { ...answer, input: out.json(`${e.slug}/questions/${n}.json`, doc) }
}

/** A trial's own answer, with what its model was sent saved as `questions/<n>.json` in its directory. */
function withTrialInput(
  e: EvalEntry,
  a: TrialRecord,
  { n, answer, call }: AskedTrialAnswer,
  out: Artifacts,
): TrialAnswer {
  if (!call) return answer
  const { screenshots, ...rest } = call
  const byId = new Map([[a.id, a]])
  const doc: TrialQuestionInput = {
    question: answer.question,
    model: answer.model,
    stateOptions: answer.stateOptions,
    ...(answer.artifacts !== undefined ? { artifacts: answer.artifacts } : {}),
    ...(answer.choices ? { choices: answer.choices } : {}),
    ...rest,
    ...(screenshots ? { screenshots: screenshots.map((s) => screenshotRef(s, byId)) } : {}),
  }
  const dir = `${e.slug}/${evalSlug(a.cell)}/${a.n}`
  return { ...answer, input: out.json(`${dir}/questions/${n}.json`, doc) }
}

const endOf = (startedAt: string, durationMs: number) =>
  new Date(Date.parse(startedAt) + durationMs).toISOString()

/** `value` as text, when it's longer than `OUTPUT_CAP`. */
function longText(value: unknown): string | undefined {
  const raw = typeof value === 'string' ? value : JSON.stringify(value, null, 2)
  return raw !== undefined && raw.length > OUTPUT_CAP ? raw : undefined
}

/**
 * One JSON object per line: each turn's prompt, its events, then a `turn-end`, with each
 * `c.decide()` call before the prompt of the turn it came before, or last.
 */
export function trajectoryLines(record: EvalRecord): string {
  const lines: string[] = []
  const decisions = record.decisions ?? []
  const decided = (before: (turn: number) => boolean) => {
    for (const decision of decisions) {
      if (!before(decision.turn)) continue
      lines.push(
        JSON.stringify({
          ts: decision.startedAt,
          atMs: 0,
          turn: decision.turn,
          type: 'decision',
          decision,
        }),
      )
    }
  }
  record.turns.forEach((turn, index) => {
    decided((t) => t === index)
    lines.push(
      JSON.stringify({
        ts: turn.startedAt,
        atMs: 0,
        turn: index,
        type: 'prompt',
        text: turn.prompt,
      }),
    )
    for (const event of turn.trajectory) {
      if ('input' in event || 'output' in event) {
        const input = longText(event.input)
        const output = longText(event.output)
        lines.push(
          JSON.stringify({
            turn: index,
            ...event,
            ...(input === undefined ? {} : { input: capText(input) }),
            ...(output === undefined
              ? {}
              : {
                  output: capText(output),
                  outputTruncated: {
                    bytes: Math.max(event.outputTruncated?.bytes ?? 0, Buffer.byteLength(output)),
                  },
                }),
          }),
        )
        continue
      }
      lines.push(JSON.stringify({ turn: index, ...event }))
    }
    lines.push(
      JSON.stringify({
        ts: endOf(turn.startedAt, turn.durationMs),
        atMs: turn.durationMs,
        turn: index,
        type: 'turn-end',
        status: turn.status,
        durationMs: turn.durationMs,
      }),
    )
  })
  decided((t) => t >= record.turns.length)
  return `${lines.join('\n')}\n`
}

/** What the trial's `c.decide()` calls used, apart from the agent's usage and cost. */
function decisionUse(decisions: readonly DecisionRecord[]): DecisionUseSpend {
  const costs = decisions.flatMap((d) => (d.costUsd === undefined ? [] : [d.costUsd]))
  return {
    calls: decisions.length,
    usage: sumUsage(decisions.map((d) => d.usage)),
    ...(costs.length ? { costUsd: costs.reduce((a, b) => a + b, 0) } : {}),
  }
}

/** Every stream part the harness sent, for debugging the normalizer (`REEVAL_RAW_TRAJECTORY=1`). */
export function rawLines(record: EvalRecord): string | null {
  if (!record.turns.some((t) => t.raw)) return null
  const lines = record.turns.flatMap((turn, index) =>
    (turn.raw ?? []).map((part) => JSON.stringify({ turn: index, ...(part as object) })),
  )
  return `${redactSplitSecrets(lines).join('\n')}\n`
}

/** A clipped prompt or message for `subagents[]`, cut as a turn's final message is. */
function clipped(text: string): string {
  const s = maskedOver(text, TURN_TEXT_LIMIT)
  return s.length > TURN_TEXT_LIMIT ? `${s.slice(0, TURN_TEXT_LIMIT)}…` : s
}

const TOOL_LIKE = new Set(['tool', 'file-edit', 'web-search', 'web-fetch'])

/** The subagents each turn spawned, numbered across the trial, with their events counted. */
function subagentRecords(turns: EvalRecord['turns']): SubagentRecord[] {
  let n = 0
  return turns.flatMap((t, turn) =>
    (t.subagents ?? []).map((s) => {
      const own = t.trajectory.filter((e) => 'subagent' in e && e.subagent === s.id)
      const streamed = s.events === 'streamed'
      const { id, ...rest } = s
      return {
        id,
        n: ++n,
        ...rest,
        turn,
        prompt: clipped(s.prompt),
        ...(s.finalMessage !== undefined ? { finalMessage: clipped(s.finalMessage) } : {}),
        toolCalls: streamed ? own.filter((e) => TOOL_LIKE.has(e.type)).length : null,
        fileEdits: streamed ? own.filter((e) => e.type === 'file-edit').length : null,
      }
    }),
  )
}

/** See `activity.llmCalls`. */
export function llmCalls(turns: EvalRecord['turns'], stepPerCall: boolean): number | null {
  const calls = turns.flatMap((t) => t.trajectory.filter((e) => e.type === 'model-call'))
  if (calls.some((c) => c.stream)) return null
  if (calls.length) return calls.filter((c) => c.role !== 'side').length
  if (!stepPerCall) return null
  const steps = turns.map((t) => t.trajectory.reduce((n, e) => Math.max(n, e.step ?? 0), 0))
  return steps.some((n) => n > 0) ? steps.reduce((n, s) => n + s, 0) : null
}

function activity(record: EvalRecord, stepPerCall: boolean): TrialRecord['activity'] {
  const events = record.turns.flatMap((t) => t.trajectory)
  const count = (type: string) => events.filter((e) => e.type === type).length
  const web = (type: WebEventType) => {
    const n = count(type)
    return n === 0 && record.turns.some((t) => t.unreported?.includes(type)) ? null : n
  }
  const turns = record.turns.map((t) =>
    t.reasoningMs !== undefined
      ? t.reasoningMs
      : t.trajectory.reduce(
          (n, e) => n + (e.type === 'reasoning' && !e.subagent ? (e.durationMs ?? 0) : 0),
          0,
        ),
  )
  const reasoningMs =
    turns.length === 0 || turns.some((ms) => ms === null)
      ? null
      : turns.reduce((n: number, ms) => n + (ms ?? 0), 0)
  const toolDurations = events.flatMap((e) =>
    e.type !== 'model-call' &&
    'durationMs' in e &&
    typeof e.durationMs === 'number' &&
    !('durationInferred' in e && e.durationInferred)
      ? [e.durationMs]
      : [],
  )
  const stalledTools = events.filter((e) => 'stalled' in e && e.stalled).length
  return {
    tools: count('tool'),
    llmCalls: llmCalls(record.turns, stepPerCall),
    fileEdits: count('file-edit'),
    webSearches: web('web-search'),
    webFetches: web('web-fetch'),
    reasoningMs,
    stalledTools,
    maxToolMs: toolDurations.length ? Math.max(...toolDurations) : null,
  }
}

const block = (label: string, text: string) => {
  const body = capText(text)
  return `--- ${label}\n${body}${body.endsWith('\n') || !body ? '' : '\n'}`
}

const output = (r: ExecResult) => `${block('stdout', r.stdout)}${block('stderr', r.stderr)}`

/** The command, its exit and output; with `retries`, each try's exit and output in turn. */
function checkLog(c: EvalRecord['checks'][number]): string {
  const head = `$ ${c.command}\nexit ${c.exitCode}`
  if (!c.retries || !c.tries?.length) return `${head}\n${output(c)}`
  const of = c.retries + 1
  const tries = c.tries.map(
    (t, i) =>
      `\ntry ${i + 1} of ${of}: exit ${t.exitCode} after ${formatDuration(t.durationMs)}\n${output(t)}`,
  )
  return `${head}, ${checkTries(c) ?? `passed on try 1 of ${of}`}\n${tries.join('')}`
}

/** A `c.exec` as its line of `execs.jsonl`, its output capped. */
function execLine(c: EvalRecord['checks'][number]): string {
  return `${JSON.stringify(execLineOf(c))}\n`
}

/** A `c.exec` result as `execs.jsonl` keeps it, before masking. */
export function execLineOf(c: EvalRecord['checks'][number]): ExecLine {
  return {
    command: c.command,
    ...(c.label !== undefined ? { label: c.label } : {}),
    exitCode: c.exitCode,
    stdout: capText(c.stdout),
    stderr: capText(c.stderr),
    durationMs: c.durationMs,
    ...(c.turn !== undefined ? { turn: c.turn } : {}),
    ...(c.retries && c.tries
      ? {
          retries: c.retries,
          tries: c.tries.map((t) => ({ exitCode: t.exitCode, durationMs: t.durationMs })),
        }
      : {}),
  }
}

/**
 * The trial's kept workspace, its archive moved from its staging sidecar and its manifest added
 * to `files`; none past the run's cap, or when the sidecar is gone.
 */
export async function placeWorkspace(
  { sha256: archiveSha256, ...kept }: NonNullable<EvalRecord['workspace']>,
  dir: string,
  out: Artifacts,
  stagingRecord: string | undefined,
  files: TrialFiles,
  runLimit = RUN_WORKSPACE_LIMIT,
): Promise<KeptWorkspace> {
  if (kept.skipped) return kept
  const notKept = (cause: 'size' | 'error', message: string): KeptWorkspace => ({
    ...kept,
    files: 0,
    bytes: 0,
    masked: [],
    dropped: [],
    skipped: { cause, message },
  })
  const sidecar = stagingRecord?.replace(/\.json$/, '.workspace')
  const manifest =
    sidecar && archiveSha256
      ? await readFile(join(sidecar, WORKSPACE_MANIFEST), 'utf8').catch(() => null)
      : null
  const archive = sidecar && join(sidecar, WORKSPACE_ARCHIVE)
  if (manifest === null || !archive || !(await stat(archive).catch(() => null))) {
    return notKept('error', "its archive was gone from the run's staging folder")
  }
  if (out.workspaceBytes + kept.bytes > runLimit) {
    return notKept('size', `the run's kept workspaces passed ${formatBytes(runLimit)}`)
  }
  const path = `${dir}/${WORKSPACE_ARCHIVE}`
  out.moves.set(path, archive)
  out.workspaceBytes += kept.bytes
  files.workspace = { path, sha256: archiveSha256 as string, bytes: kept.bytes }
  files.workspaceManifest = out.add(`${dir}/${WORKSPACE_MANIFEST}`, manifest)
  return kept
}

/**
 * The trial's observations as recorded: each value's sha256 of its JSON as finally masked, and
 * a large one's file moved from its staging sidecar to `observations/<n>.json`.
 */
async function placeObservations(
  observations: Observation[],
  dir: string,
  out: Artifacts,
  stagingRecord: string | undefined,
): Promise<Observation[]> {
  const placed: Observation[] = []
  for (const o of observations) {
    if (!o.file) {
      placed.push({ ...o, sha256: sha256(JSON.stringify(o.value)) })
      continue
    }
    const sidecar = stagingRecord?.replace(/\.json$/, '.observations')
    const json = sidecar
      ? await readFile(join(sidecar, o.file.path), 'utf8').catch(() => null)
      : null
    const { file: _staged, sha256: _, ...rest } = o
    if (json === null) {
      placed.push(rest)
      continue
    }
    const file = out.add(`${dir}/observations/${o.file.path}`, json)
    placed.push({ ...rest, sha256: file.sha256, file })
  }
  return placed
}

/** Dependency and binary noise dropped, and each remaining file's diff capped. */
export function historyPatch(patch: string): string {
  return patchForJudge(patch)
    .split(/(?=^diff --git )/m)
    .map((part) => capText(part))
    .join('')
}

/** The diff's files as the record keeps them: dependency directories collapsed, with line counts. */
export function changedFiles(
  files: FileChange[],
  patch?: string | null,
): FinalState['changedFiles'] {
  const lines = new Map(
    (patch ? splitPatch(patch) : []).map((p) => [p.path, { added: p.added, removed: p.removed }]),
  )
  const { kept, dirs } = collapseDependencies(files, (f) => f.path)
  return [
    ...kept.map((f) => {
      const stats = lines.get(f.path)
      const lockfile = isLockfile(f.path)
      return {
        ...f,
        ...(stats ? { added: stats.added, removed: stats.removed } : {}),
        ...(lockfile ? { lockfile: true } : {}),
      }
    }),
    ...dirs.map((d) => ({ path: d.dir, status: 'added' as const, count: d.count })),
  ]
}

/** Judge inputs whose diff is the recorded diff point at `diff.patch` instead of repeating it. */
function judgeInputs(record: EvalRecord, diff: string | null, diffPath: string) {
  return (record.judgeInputs ?? []).map((input) => {
    if (diff === null || input.state.diff !== diff) return input
    return { ...input, state: { ...input.state, diff: { $ref: diffPath, sha256: sha256(diff) } } }
  })
}

/** What the run's trials have in common, gathered while their records are read. */
class Seen {
  /** Each trial's earlier infra errors, from staging's `retries.json`, by key. */
  retries = new Map<string, TrialRetry[]>()
  readonly sources = new Map<string, EvalEntry['sources']>()
  readonly byEval = new Map<string, EvalEntry>()
  readonly contexts = new Map<string, ContextFile>()
  readonly resolvedJudges = new Set<string>()
  readonly images = new Map<string, Stack['images'][number]>()
  readonly environments = new Map<string, EnvironmentRecord>()
  readonly harnesses = new Map<
    string,
    Omit<Stack['harnesses'][number], 'resolvedModels' | 'resolvedEffort'>
  >()
  readonly resolvedHarnesses = new Map<string, Set<string>>()
  /** Every pair `where` left out of a pooled family, by family id, from its cases' plans. */
  readonly familyExcluded = new Map<string, ExcludedPair[]>()
  /** Keys of the trials kept from the previous record on resume. */
  readonly kept = new Set<string>()
  /** Registry digests found by the preflight, by image id. */
  readonly digests: Map<string, string[]>

  constructor(sandbox: SandboxVersions) {
    this.digests = new Map(sandbox.images.map((i) => [i.id, i.repoDigests]))
  }

  add(record: EvalRecord | null, cell: Cell, e: EngineEval): void {
    for (const c of record?.context ?? []) this.contexts.set(`${c.path}\0${c.sha256}`, c)
    for (const j of record?.judgements ?? []) {
      if (j.resolvedModel) this.resolvedJudges.add(j.resolvedModel)
    }
    if (record?.image) {
      const repoDigests = this.digests.get(record.image.id) ?? []
      this.images.set(record.image.id, { ...record.image, repoDigests })
    }
    if (record?.environment && record.environment.name !== NO_ENVIRONMENT) {
      const key = `${record.environment.name}\0${record.environment.digest}`
      this.environments.set(key, record.environment)
    }
    if (e.trial) {
      const h = e.trial.agent
      this.harnesses.set(cell.harness, {
        id: cell.harness,
        kind: h.harness,
        model: harnessModel(h),
        effort: harnessEffort(h) ?? null,
      })
    }
    const resolved = this.resolvedHarnesses.get(cell.harness) ?? new Set<string>()
    for (const t of record?.turns ?? []) if (t.model) resolved.add(t.model)
    this.resolvedHarnesses.set(cell.harness, resolved)
  }

  /**
   * A kept trial has no worker record left, so what `add` reads from one comes from the
   * previous record instead: its image, environment, context files and resolved models.
   */
  addKept(
    previous: RunRecord,
    kept: TrialRecord,
    cell: Cell,
    environmentDigest: string | null,
    planned: boolean,
  ): void {
    this.kept.add(kept.key)
    for (const c of kept.context) this.contexts.set(`${c.path}\0${c.sha256}`, c)
    for (const j of kept.judgements) {
      if (j.resolvedModel) this.resolvedJudges.add(j.resolvedModel)
    }
    const image = previous.stack.images.find((i) => i.id === kept.imageId)
    if (image && !this.images.has(image.id)) this.images.set(image.id, image)
    const environment = previous.environments.find((x) => x.digest === environmentDigest)
    if (environment) {
      this.environments.set(`${environment.name}\0${environment.digest}`, environment)
    }
    const harness = previous.stack.harnesses.find((h) => h.id === cell.harness)
    if (!planned && harness && !this.harnesses.has(cell.harness)) {
      const { resolvedModels: _, resolvedEffort: __, ...rest } = harness
      this.harnesses.set(cell.harness, rest)
    }
    const resolved = this.resolvedHarnesses.get(cell.harness) ?? new Set<string>()
    for (const t of kept.turns) if (t.model) resolved.add(t.model)
    this.resolvedHarnesses.set(cell.harness, resolved)
  }

  entry(
    e: EngineEval,
    sources: EvalEntry['sources'],
    from: Pick<EvalEntry, 'source' | 'revision'>,
  ): EvalEntry {
    let entry = this.byEval.get(e.id)
    if (!entry) {
      const key = e.id
      entry = {
        id: e.id,
        key,
        slug: evalSlug(key),
        file: e.file,
        group: e.group,
        name: e.name,
        tags: e.trial?.tags ?? [],
        ...(e.trial?.plan.compare ? { compare: e.trial.plan.compare } : {}),
        ...(e.trial?.family ? { family: familyOf(e.trial.family) } : {}),
        ...(e.trial?.plan.excluded ? { excluded: e.trial.plan.excluded } : {}),
        fingerprint: '',
        sources,
        ...(from.source ? { source: from.source } : {}),
        ...(from.revision !== undefined ? { revision: from.revision } : {}),
        outcome: 'skipped',
        todo: e.todo === true,
        ...(e.skip ? { skip: true as const } : {}),
        minScore: e.trial?.minScore ?? 1,
        gated: (e.trial?.gates.length ?? 0) > 0,
        gates: (e.trial?.gates ?? []).map((g) => ({ ...g, outcome: 'skipped' as const })),
        passRate: null,
        cells: [],
        trials: [],
      }
      this.byEval.set(e.id, entry)
    }
    const familyExcluded = e.trial?.plan.familyExcluded
    if (entry.family && familyExcluded) this.familyExcluded.set(entry.family.id, familyExcluded)
    return entry
  }
}

const familyOf = ({ id, name, case: index, cases }: FamilyMeta): EvalEntry['family'] => ({
  id,
  name,
  case: index,
  cases,
})

const UNKNOWN_CELL: Cell = {
  key: 'unknown',
  harness: 'unknown',
  environment: 'unknown',
  sandbox: 'unknown',
  role: 'baseline',
}

/** A cell known only by its key, `<harness>/<environment>/<sandbox>`. */
const cellOfKey = (key: string): Cell => ({
  ...UNKNOWN_CELL,
  key,
  harness: key.split('/')[0] ?? 'unknown',
  environment: key.split('/')[1] ?? 'unknown',
  sandbox: key.split('/')[2]?.replace(/#\d+$/, '') ?? 'unknown',
})

/** Cells whose fingerprint came from a trial that ran, not one that was skipped. */
const measured = new WeakSet<CellRecord>()

const EMPTY_PARTS: FingerprintParts = {
  sources: '',
  harness: '',
  environment: null,
  image: null,
  agentCli: null,
  judge: '',
  context: '',
}

const EMPTY_METRICS = cellMetrics([])

function cellOf(
  entry: EvalEntry,
  cell: Cell,
  agent: Agent | undefined,
  gateway?: ResolvedGateway,
  bestOf?: number,
): CellRecord {
  let found = entry.cells.find((c) => c.key === cell.key)
  if (!found) {
    found = {
      ...cell,
      ...(gateway ? { gateway: gateway.name } : {}),
      ...(bestOf !== undefined ? { bestOf } : {}),
      fingerprint: '',
      fingerprintParts: EMPTY_PARTS,
      environmentDigest: null,
      agent: {
        id: cell.harness,
        harness: agent?.harness ?? 'unknown',
        model: agent ? harnessModel(agent) : null,
      },
      effort: agent ? (harnessEffort(agent) ?? null) : null,
      overrides: [],
      trials: 0,
      pass: 0,
      fail: 0,
      infraError: 0,
      skipped: 0,
      passRate: null,
      metrics: EMPTY_METRICS,
      outcome: 'skipped',
    }
    entry.cells.push(found)
  }
  return found
}

/**
 * Over the judge's model, threshold and version: a new judge is a new measurement. The inputs each
 * call shows are in its eval file's sources already.
 */
type JudgeFingerprint = string

async function copyRef(
  ref: FileRef,
  from: string | null | undefined,
  out: Artifacts,
): Promise<FileRef> {
  if (!from) return ref
  const source = join(from, ...ref.path.split('/'))
  if (ref.path.endsWith('.gz')) {
    if (!(await stat(source).catch(() => null))) return ref
    out.copies.set(ref.path, source)
    return ref
  }
  const bytes = await readFile(source).catch(() => null)
  if (!bytes) return ref
  return out.add(ref.path, Buffer.from(bytes).toString('utf8'))
}

/** A completed trial from a previous assemble of this runId, kept on resume. */
async function addPreviousTrial(
  e: Pick<EngineEval, 'id' | 'key' | 'file' | 'group' | 'name' | 'trial'>,
  kept: TrialRecord,
  seen: Seen,
  out: Artifacts,
  judge: JudgeFingerprint,
  previous: RunRecord,
  previousArtifacts?: string | null,
): Promise<void> {
  const before = previous.evals.find((p) => p.id === e.id)
  const beforeCell = before?.cells.find((c) => c.key === kept.cell)
  const cell: Cell =
    e.trial?.cell ??
    (beforeCell && {
      key: beforeCell.key,
      harness: beforeCell.harness,
      environment: beforeCell.environment,
      sandbox: beforeCell.sandbox,
      role: beforeCell.role,
      ...(beforeCell.variant !== undefined ? { variant: beforeCell.variant } : {}),
    }) ??
    cellOfKey(kept.cell)
  const sources = before?.sources ?? []
  const { source, revision } = e.trial ?? before ?? {}
  const stub: EngineEval = {
    id: e.id,
    key: e.key,
    file: e.file,
    group: e.group,
    name: e.name,
    trial: e.trial,
    state: 'skipped',
    durationMs: kept.durationMs,
    errors: [],
    formattedErrors: [],
    meta: undefined,
    ...(before?.todo ? { todo: true as const } : {}),
    ...(before?.skip ? { skip: true as const } : {}),
  }
  seen.add(null, cell, stub)
  seen.addKept(previous, kept, cell, beforeCell?.environmentDigest ?? null, e.trial !== undefined)
  const entry = seen.entry(stub, sources, { source, revision })
  // Unplanned this time, the case keeps the pairs `where` left it out of and its prior gates.
  if (!e.trial && before) {
    if (!entry.excluded && before.excluded) entry.excluded = before.excluded
    entry.minScore = before.minScore
    entry.gated = before.gated
    entry.gates = before.gates.map((g) => ({ ...g }))
  }
  const created = !entry.cells.some((c) => c.key === cell.key)
  const cellRecord = cellOf(
    entry,
    cell,
    e.trial?.agent,
    e.trial?.gateway,
    e.trial ? e.trial.bestOf : beforeCell?.bestOf,
  )
  if (created && beforeCell && !e.trial) {
    cellRecord.agent = { ...beforeCell.agent }
    cellRecord.effort = beforeCell.effort
    if (beforeCell.gateway !== undefined) cellRecord.gateway = beforeCell.gateway
  }
  const files: TrialFiles = {}
  for (const [name, ref] of Object.entries(kept.finalState.files) as Array<
    [keyof TrialFiles, TrialFiles[keyof TrialFiles]]
  >) {
    if (!ref) continue
    files[name] = (await copyRef(ref, previousArtifacts, out)) as never
  }
  const copiedArtifacts = []
  for (const art of kept.finalState.artifacts ?? []) {
    if (!previousArtifacts) {
      copiedArtifacts.push(art)
      continue
    }
    const bytes = await readFile(join(previousArtifacts, ...art.path.split('/'))).catch(() => null)
    const copy = { ...art, ...(bytes ? out.addBinary(art.path, bytes) : {}) }
    if ('capture' in copy && copy.capture?.page) {
      copy.capture = {
        ...copy.capture,
        page: await copyRef(copy.capture.page, previousArtifacts, out),
      }
    }
    copiedArtifacts.push(copy)
  }
  const checks = []
  for (const c of kept.checks) {
    checks.push({
      ...c,
      log: c.log ? await copyRef(c.log, previousArtifacts, out) : c.log,
    })
  }
  const answers = []
  for (const q of kept.answers ?? []) {
    answers.push(q.input ? { ...q, input: await copyRef(q.input, previousArtifacts, out) } : q)
  }
  const observations = []
  for (const o of kept.observations ?? []) {
    observations.push(o.file ? { ...o, file: await copyRef(o.file, previousArtifacts, out) } : o)
  }
  out.workspaceBytes += files.workspace?.bytes ?? 0
  const { snapshots: keptSnapshots, finalState: keptFinalState, ...rest } = kept
  const snapshots = keptSnapshots
    ? await placeSnapshots(
        keptSnapshots,
        (s) => ({
          to: s.path ?? '',
          from: previousArtifacts && s.path && join(previousArtifacts, ...s.path.split('/')),
        }),
        out,
      )
    : []
  entry.trials.push({
    ...rest,
    seq: null,
    finalState: {
      changedFiles: keptFinalState.changedFiles,
      files,
      artifacts: copiedArtifacts,
    },
    checks,
    ...(answers.length ? { answers } : {}),
    ...(observations.length ? { observations } : {}),
    ...(snapshots.length ? { snapshots } : {}),
  })
  if (measured.has(cellRecord)) return
  measured.add(cellRecord)
  if (beforeCell?.fingerprint) {
    cellRecord.fingerprintParts = beforeCell.fingerprintParts
    cellRecord.fingerprint = beforeCell.fingerprint
    cellRecord.environmentDigest = beforeCell.environmentDigest
    if (cellRecord.overrides.length === 0) cellRecord.overrides = [...beforeCell.overrides]
  } else {
    const resolvedGates: ResolvedGate[] = entry.gates.map(({ outcome: _o, actual: _a, ...g }) => g)
    const parts: FingerprintParts = {
      sources: sourcesPart(source, revision, sources),
      harness: harnessPart(e.trial?.agent),
      environment: cellRecord.environmentDigest,
      image: kept.imageId,
      agentCli: null,
      judge,
      context: sha256(JSON.stringify(kept.context)),
      ...gatewayPart(e.trial?.gateway),
      ...gatePart(resolvedGates),
      ...thresholdPart(entry.minScore),
    }
    cellRecord.fingerprintParts = parts
    cellRecord.fingerprint = fingerprintOf(parts)
  }
}

/** The earlier infra errors of a trial that ran again, less the try its record still is. */
function retriesOf(
  retries: TrialRetry[] | undefined,
  record: EvalRecord | null,
): Pick<TrialRecord, 'retries'> {
  const earlier = (retries ?? []).filter(
    (r) =>
      !(
        record?.outcome === 'infra_error' &&
        r.at === (record.startedAt ?? null) &&
        r.error.message === record.error?.message
      ),
  )
  return earlier.length ? { retries: earlier } : {}
}

/** Reads one trial's worker record, files its artifacts and adds it to its eval and cell. */
async function addTrial(
  e: EngineEval,
  ctx: RunContext,
  seen: Seen,
  out: Artifacts,
  judge: JudgeFingerprint,
  previous?: RunRecord | null,
  previousArtifacts?: string | null,
  unplanned?: { cell: Cell; n: number },
): Promise<void> {
  const cell = e.trial?.cell ?? unplanned?.cell ?? UNKNOWN_CELL
  const n = e.trial?.n ?? unplanned?.n ?? 1
  const kept = previousTrial(previous, e.key)
  const record = await readRecord(join(ctx.stagingDir, 'evals', recordFileName(e.key)))
  // A resume or retry that ran an infra error again, then died before it assembled, left the
  // newer outcome in staging.
  const rerun =
    kept?.outcome === 'infra_error' && !!record && isKeptTrial(record.outcome, record.error)
  if (
    previous &&
    e.state === 'skipped' &&
    kept &&
    !rerun &&
    isCompletedTrial(kept.outcome, kept.error)
  ) {
    await addPreviousTrial(e, kept, seen, out, judge, previous, previousArtifacts)
    return
  }
  const { outcome, error } = mergeOutcome(e, record)
  if (!seen.sources.has(e.file)) {
    seen.sources.set(e.file, await evalFile(ctx.config.root, e.file))
  }
  const sources = seen.sources.get(e.file) ?? []
  const source = e.trial?.source
  const revision = e.trial?.revision
  const context = record?.context ?? []
  seen.add(record, cell, e)
  const entry = seen.entry(e, sources, { source, revision })
  // A trial that ran now saw the files as they are; a kept one may have created the entry.
  if (record) entry.sources = sources
  const cellRecord = cellOf(entry, cell, e.trial?.agent, e.trial?.gateway, e.trial?.bestOf)
  if (record?.environment?.overrides.length && cellRecord.overrides.length === 0) {
    cellRecord.overrides = [...record.environment.overrides]
  }
  const environment = record?.environment
  if (environment && environment.name !== NO_ENVIRONMENT) {
    cellRecord.environmentDigest = environment.digest
  }
  // Skipped trials never ran, so they have no environment or image to fingerprint.
  if (!cellRecord.fingerprint || record) {
    if (record) measured.add(cellRecord)
    const resolvedGates: ResolvedGate[] = entry.gates.map(({ outcome: _o, actual: _a, ...g }) => g)
    const parts: FingerprintParts = {
      sources: sourcesPart(source, revision, sources),
      harness: harnessPart(e.trial?.agent),
      environment: environment?.digest ?? null,
      image: record?.image?.id ?? record?.vmImage?.digest ?? record?.sandboxBase?.key ?? null,
      agentCli: record?.image?.agentCli ?? null,
      judge,
      context: sha256(JSON.stringify(context)),
      ...gatewayPart(e.trial?.gateway),
      ...gatePart(resolvedGates),
      ...thresholdPart(e.trial?.minScore),
    }
    cellRecord.fingerprintParts = parts
    cellRecord.fingerprint = fingerprintOf(parts)
  }
  const kind = e.trial?.agent.harness
  entry.trials.push({
    key: trialKey(entry.key, cell.key, n),
    id: trialId(cell.key, n),
    cell: cell.key,
    n,
    seq: null,
    startedAt: record?.startedAt ?? null,
    imageId: record?.image?.id ?? null,
    ...(record?.vmImage ? { vmImage: record.vmImage } : {}),
    ...(record?.sandboxBase ? { sandboxBase: record.sandboxBase } : {}),
    ...(record?.resources ? { resources: record.resources } : {}),
    env: record?.env ?? { vars: [], secrets: [], brokered: [] },
    context,
    egress: record?.egress ?? null,
    servedModels: record?.servedModels ?? null,
    ...(record?.askedModels?.length ? { askedModels: record.askedModels } : {}),
    ...(record?.upstreams?.length ? { upstreams: record.upstreams } : {}),
    ...(record?.reportedCostUsd !== undefined ? { reportedCostUsd: record.reportedCostUsd } : {}),
    ...(record?.secretWarnings?.length ? { secretWarnings: record.secretWarnings } : {}),
    effort: e.trial ? (harnessEffort(e.trial.agent) ?? null) : null,
    servedEffort:
      servedEffortOf([
        ...(record?.servedModels ?? []),
        ...(record?.turns ?? []).map((t) => t.model),
      ]) ?? null,
    outcome,
    error,
    ...(record?.turnStatusRead !== undefined ? { turnStatusRead: record.turnStatusRead } : {}),
    durationMs: e.durationMs,
    ...retriesOf(seen.retries.get(e.key), record),
    ...(await trialEvidence(
      record,
      `${entry.slug}/${evalSlug(cell.key)}/${n}`,
      out,
      join(ctx.stagingDir, 'evals', recordFileName(e.key)),
      isAgentKind(kind) && AGENTS[kind]?.stepPerCall === true,
    )),
  })
}

/** A snapshot's file or directory name: `final`, or `final.tar.gz` compressed. */
const fileOf = (s: Snapshot) => (s.form === 'tar.gz' ? `${s.name}.tar.gz` : s.name)

/**
 * The run's secret warnings: its trials', each with its trial's key; nothing when there's
 * none.
 */
function secretWarningsOf(trials: readonly TrialRecord[]): Pick<RunRecord, 'secretWarnings'> {
  const all = trials.flatMap((a) => (a.secretWarnings ?? []).map((w) => ({ ...w, trialId: a.key })))
  return all.length ? { secretWarnings: all } : {}
}

/**
 * The trial's snapshots with their paths in the run's directory, each moved there from where
 * `place` says it waits; one whose files are gone (a resumed run's, from a run that kept none)
 * is dropped.
 */
async function placeSnapshots(
  snapshots: Snapshot[],
  place: (s: Snapshot) => { to: string; from: string | null | undefined },
  out: Artifacts,
): Promise<Snapshot[]> {
  const placed: Snapshot[] = []
  for (const s of snapshots) {
    if (s.skipped) {
      placed.push({ ...s, path: null })
      continue
    }
    const { to, from } = place(s)
    const path = from ? await out.move(to, from) : null
    if (path) placed.push({ ...s, path })
  }
  return placed
}

/** Turns, timings, activity, verdicts, checks and changed files, with their artifact files. */
async function trialEvidence(
  record: EvalRecord | null,
  dir: string,
  out: Artifacts,
  stagingRecord: string,
  stepPerCall: boolean,
): Promise<
  Pick<
    TrialRecord,
    | 'turns'
    | 'usage'
    | 'timings'
    | 'activity'
    | 'judgements'
    | 'startRetries'
    | 'setupProcesses'
    | 'snapshots'
    | 'workspace'
    | 'serves'
    | 'checks'
    | 'finalState'
  >
> {
  const files: TrialFiles = {}
  const capturedArtifacts: NonNullable<FinalState['artifacts']> = []
  if (record?.setup?.length) {
    const log = record.setup
      .map(
        (s) =>
          `$ ${s.run}\n${s.exitCode === null ? 'timed out' : `exit ${s.exitCode}`} after ${s.durationMs}ms\n${capText(s.output)}${s.output.endsWith('\n') || !s.output ? '' : '\n'}`,
      )
      .join('\n')
    files.setupLog = out.add(`${dir}/setup.log`, log)
  }
  if (record && (record.turns.length > 0 || record.decisions?.length)) {
    files.trajectory = out.add(`${dir}/trajectory.jsonl`, trajectoryLines(record))
    const raw = rawLines(record)
    if (raw) files.rawTrajectory = out.add(`${dir}/trajectory.raw.jsonl`, raw)
  }
  const rawPatch = record?.diff?.patch ?? null
  const patch = rawPatch !== null ? historyPatch(rawPatch) : null
  if (patch !== null) files.diff = out.add(`${dir}/diff.patch`, patch)
  if (record?.judgeInputs?.length) {
    files.judgeInput = out.json(`${dir}/judge-input.json`, judgeInputs(record, patch, 'diff.patch'))
  }
  if (record?.artifacts?.length && stagingRecord) {
    const sidecar = stagingRecord.replace(/\.json$/, '.artifacts')
    for (const art of record.artifacts) {
      const png = await readFile(join(sidecar, `${art.name}.png`)).catch(() => null)
      if (!png) continue
      const page = await readFile(join(sidecar, `${art.name}.capture.json`), 'utf8').catch(
        () => null,
      )
      let capture = art.capture
      if (capture) {
        // The staged `page` is relative to the trial: placed again here, or dropped with its file.
        const { page: _staged, ...meta } = capture
        capture =
          page === null
            ? meta
            : { ...meta, page: out.add(`${dir}/artifacts/${art.name}.capture.json`, page) }
      }
      capturedArtifacts.push({
        ...out.addBinary(`${dir}/artifacts/${art.name}.png`, png),
        name: art.name,
        mediaType: art.mediaType,
        ...(capture ? { capture } : {}),
      })
    }
  }
  const snapshots = record?.snapshots
    ? await placeSnapshots(
        record.snapshots,
        (s) => ({
          to: `${dir}/snapshots/${fileOf(s)}`,
          from: stagingRecord && join(stagingRecord.replace(/\.json$/, '.snapshots'), fileOf(s)),
        }),
        out,
      )
    : []
  if (record?.checks.length) {
    files.execs = out.add(`${dir}/execs.jsonl`, record.checks.map(execLine).join(''))
  }
  if (record?.decisions?.length) {
    files.decisions = out.add(
      `${dir}/decisions.jsonl`,
      record.decisions.map((d) => `${JSON.stringify(d)}\n`).join(''),
    )
  }
  const workspace = record?.workspace
    ? await placeWorkspace(record.workspace, dir, out, stagingRecord, files)
    : undefined
  const observations = record?.observations?.length
    ? await placeObservations(record.observations, dir, out, stagingRecord)
    : []
  const judgments: JudgmentRecord[] = (record?.judgements ?? []).map(({ call, ...j }, i) => ({
    ...j,
    key: judgmentKey(call ?? i, j.question),
  }))
  return {
    turns: (record?.turns ?? []).map((t) => {
      const error = turnError(t.trajectory)
      // Harness label first; else the gateway's main model-call in this turn's window.
      const fromGateway = (t.trajectory ?? [])
        .filter(
          (e) =>
            e.type === 'model-call' &&
            e.model &&
            (e.role === 'main' || e.role === undefined || e.stream),
        )
        .map((e) => (e.type === 'model-call' ? e.model : null))
        .find((m): m is string => !!m)
      const servedModel = t.model ?? fromGateway ?? null
      const effort = effortFromModelLabel(servedModel) ?? null
      const calls = (t.trajectory ?? []).flatMap((e) =>
        e.type === 'model-call' && e.usage && e.role !== 'side' ? [e.usage] : [],
      )
      return {
        prompt: t.prompt,
        status: t.status,
        startedAt: t.startedAt,
        durationMs: t.durationMs,
        usage: t.usage ?? null,
        ...(t.agentUsage !== undefined ? { agentUsage: t.agentUsage } : {}),
        ...(t.subagentUsage ? { subagentUsage: t.subagentUsage } : {}),
        model: t.model ?? null,
        servedModel,
        servedEffort: effort,
        unreported: t.unreported ?? [],
        error,
        ...(t.status === 'error' ? { errorKind: turnErrorKind(error) } : {}),
        ...(t.mcpStartup ? { mcpStartup: t.mcpStartup } : {}),
        ...(t.reasoningMs !== undefined ? { reasoningMs: t.reasoningMs } : {}),
        ...(t.timeSplit ? { timeSplit: t.timeSplit } : {}),
        ...(t.cost ? { cost: t.cost } : {}),
        ...(calls.length ? { callUsage: calls } : {}),
        text: turnText(t.text),
      }
    }),
    usage: sumUsage((record?.turns ?? []).map((t) => t.usage)),
    ...(record?.turns.some((t) => t.subagents?.length)
      ? { subagents: subagentRecords(record.turns) }
      : {}),
    ...(record?.timeSplit ? { timeSplit: record.timeSplit } : {}),
    ...(record?.captureUse ? { captureUse: record.captureUse } : {}),
    ...(record?.decisions?.length ? { decisionUse: decisionUse(record.decisions) } : {}),
    timings: record?.timings ?? { setupMs: 0, agentMs: 0, diffMs: 0, checksMs: 0, judgeMs: 0 },
    activity: record
      ? activity(record, stepPerCall)
      : {
          tools: 0,
          llmCalls: null,
          fileEdits: 0,
          webSearches: 0,
          webFetches: 0,
          reasoningMs: null,
          stalledTools: 0,
          maxToolMs: null,
        },
    judgements: judgments,
    ...(record?.startRetries?.length ? { startRetries: record.startRetries } : {}),
    ...(record?.setupProcesses?.length ? { setupProcesses: record.setupProcesses } : {}),
    ...(snapshots.length ? { snapshots } : {}),
    ...(workspace ? { workspace } : {}),
    ...(record?.serves?.length ? { serves: record.serves } : {}),
    ...(record?.assertions?.length ? { assertions: record.assertions } : {}),
    ...(observations.length ? { observations } : {}),
    ...(record?.failure ? { failure: record.failure } : {}),
    ...(record?.grades?.length ? { grades: record.grades } : {}),
    ...(record?.score !== undefined ? { score: record.score } : {}),
    checks: (record?.checks ?? []).map((c, i) => ({
      command: c.command,
      ...(c.label !== undefined ? { label: c.label } : {}),
      exitCode: c.exitCode,
      durationMs: c.durationMs,
      ...(c.turn !== undefined ? { turn: c.turn } : {}),
      log: out.add(`${dir}/checks/${i + 1}.log`, checkLog(c)),
      ...(c.retries && c.tries
        ? {
            retries: c.retries,
            tries: c.tries.map((t) => ({ exitCode: t.exitCode, durationMs: t.durationMs })),
          }
        : {}),
    })),
    finalState: {
      changedFiles: changedFiles(record?.diff?.files ?? [], rawPatch),
      files,
      artifacts: capturedArtifacts,
    },
  }
}

/** Lift of a variant cell over the baseline on the same harness and sandbox, with its interval. */
function liftOf(
  baseline: CellRecord,
  variant: CellRecord,
  minLift: number | undefined,
): Lift | undefined {
  if (baseline.passRate === null || variant.passRate === null) return undefined
  const c = { pass: baseline.pass, counted: baseline.pass + baseline.fail }
  const v = { pass: variant.pass, counted: variant.pass + variant.fail }
  const scored = (cell: CellRecord, n: number) => (cell.scores?.meanScore ?? 0) * n
  const { points, low, high } = liftInterval(
    { pass: scored(variant, v.counted), n: v.counted },
    { pass: scored(baseline, c.counted), n: c.counted },
  )
  return {
    vs: baseline.key,
    baseline: c,
    variant: v,
    points: round3(points),
    interval: { lo: round3(low), hi: round3(high), level: 0.95, method: 'newcombe-wilson' },
    withinNoise: containsZero(low, high),
    ...(minLift !== undefined ? { minLift } : {}),
  }
}

/**
 * Marks a best-of cell's trials past its majority's first: `added` for one that ran, `skipped`
 * for one the majority before it left unrun.
 */
function markBestOf(cell: CellRecord, trials: TrialRecord[]): void {
  if (cell.bestOf === undefined) return
  const majority = majorityOf(cell.bestOf)
  let pass = 0
  let fail = 0
  for (const a of trials.filter((x) => x.cell === cell.key).sort((x, y) => x.n - y.n)) {
    if (a.n > majority) {
      if (a.outcome !== 'skipped') a.bestOf = 'added'
      else if (pass >= majority || fail >= majority) a.bestOf = 'skipped'
    }
    if (a.outcome === 'pass') pass++
    if (a.outcome === 'fail') fail++
  }
}

/** A case of an eval with several cases, which pools its gates over them. */
const pooled = (entry: EvalEntry) => (entry.family?.cases ?? 0) >= 2

/** Per-cell and per-eval counts, pass rates, lift, outcomes and fingerprints, once every trial is in. */
function rollUp(evals: EvalEntry[]): void {
  for (const entry of evals) {
    const resolvedGates: ResolvedGate[] = entry.gates.map(({ outcome: _o, actual: _a, ...g }) => g)
    const hasVariants = entry.cells.some((c) => c.role === 'variant')
    const minLift = pooled(entry) ? undefined : pooledMinLift(resolvedGates)
    for (const c of entry.cells) {
      markBestOf(c, entry.trials)
      const trials = entry.trials.filter((a) => a.cell === c.key)
      const outcomes = trials.map((a) => a.outcome)
      c.trials = outcomes.length
      c.pass = outcomes.filter((o) => o === 'pass').length
      c.fail = outcomes.filter((o) => o === 'fail').length
      c.infraError = outcomes.filter((o) => o === 'infra_error').length
      c.skipped = outcomes.filter((o) => o === 'skipped').length
      c.passRate = passRateOf(outcomes)
      c.scores = scoresOf(trials)
      c.metrics = cellMetrics(trials, c.cost)
      c.outcome = cellOutcome(outcomes, resolvedGates, {
        role: c.role,
        hasVariants,
        bestOf: c.bestOf,
      })
    }
    checkTallies(entry)
    for (const c of entry.cells) {
      if (c.role !== 'variant') continue
      const baseline = entry.cells.find(
        (x) => x.role === 'baseline' && x.harness === c.harness && x.sandbox === c.sandbox,
      )
      if (baseline) discrimination(baseline, c)
      const lift = baseline && liftOf(baseline, c, minLift)
      if (!lift) continue
      c.lift = lift
      if (
        lift.minLift !== undefined &&
        !liftPassesMin(lift.interval.lo, lift.minLift) &&
        c.outcome === 'pass'
      ) {
        c.outcome = 'fail'
      }
    }
    const evaluated = evaluateGates(resolvedGates, entry.cells, undefined, {
      pooled: pooled(entry),
    })
    entry.gated = evaluated.gated
    entry.gates = evaluated.results
    entry.outcome = evaluated.outcome
    // Its family's rate over the cases gates a case's `passRate` cells (`familiesOf`).
    if (pooled(entry) && pooledPassRate(resolvedGates) !== undefined) {
      entry.verdict = 'family'
    } else delete entry.verdict
    const targetKeys = new Set(targetCells(entry.cells).map((c) => c.key))
    entry.passRate = passRateOf(
      entry.trials.filter((a) => targetKeys.has(a.cell)).map((a) => a.outcome),
    )
    entry.scores = meanScores(targetCells(entry.cells).map((c) => c.scores))
    entry.fingerprint = sha256(
      JSON.stringify(entry.cells.map((c) => [c.key, c.fingerprint]).sort()),
    )
    for (const c of entry.cells) {
      const seen = new Map<string, { sha256: string; at?: string }>()
      for (const a of entry.trials.filter((x) => x.cell === c.key)) {
        const prompt = a.turns[0]?.prompt
        if (!prompt) continue
        const digest = sha256(prompt)
        if (!seen.has(digest)) seen.set(digest, { sha256: digest })
      }
      if (seen.size) c.prompts = [...seen.values()]
    }
  }
}

/** The run's tallies over its unfolded evals' trials. */
function summaryOf(evals: EvalEntry[]): RunSummary {
  const trials = evals.flatMap((e) => e.trials)
  const count = (o: Outcome) => trials.filter((a) => a.outcome === o).length
  const ungatedOf = (a: TrialRecord) => {
    const e = evals.find((x) => x.trials.includes(a))
    if (!e) return false
    if (!e.gated) return true
    const hasVariants = e.cells.some((c) => c.role === 'variant')
    return hasVariants && e.cells.find((c) => c.key === a.cell)?.role === 'baseline'
  }
  const notGated = trials.filter((a) => ungatedOf(a) && a.outcome === 'fail').length
  const gatedPass = trials.filter((a) => !ungatedOf(a) && a.outcome === 'pass').length
  const gatedFail = trials.filter((a) => !ungatedOf(a) && a.outcome === 'fail').length
  const ungatedPass = trials.filter((a) => ungatedOf(a) && a.outcome === 'pass').length
  const ungatedFail = trials.filter((a) => ungatedOf(a) && a.outcome === 'fail').length
  const reclassified = trials.filter(
    (a) =>
      a.outcome === 'infra_error' &&
      (a.turnStatusRead === false ||
        (a.turnStatusRead === undefined && a.turns.some((t) => t.status === 'error'))),
  ).length
  return {
    evals: evals.length,
    trials: trials.length,
    pass: count('pass'),
    fail: count('fail'),
    notGated,
    infraError: count('infra_error'),
    skipped: count('skipped'),
    counted: gatedPass + gatedFail,
    gated: { pass: gatedPass, fail: gatedFail },
    ungated: { pass: ungatedPass, fail: ungatedFail },
    reclassified,
  }
}

/**
 * A recorded run with its trials' outcomes and scores changed, rolled up again: its cells,
 * lifts, evals, families and summary, as assembly would have from those trials.
 */
export function rerollRecord(record: RunRecord): RunRecord {
  const unfolded = unfoldCases(record)
  const { evals } = unfolded
  rollUp(evals)
  const families = familiesOf(evals, (id) => unfolded.families?.find((f) => f.id === id)?.excluded)
  const { families: _families, ...rest } = unfolded
  return foldCases({
    ...rest,
    summary: { ...record.summary, ...summaryOf(evals) },
    evals,
    ...(families.length ? { families } : {}),
  })
}

/** Start order across the run, by when each trial's worker began it. */
function sequence(evals: EvalEntry[]): void {
  const started = evals
    .flatMap((e) => e.trials)
    .filter((a): a is TrialRecord & { startedAt: string } => a.startedAt !== null)
    .sort((a, b) =>
      a.startedAt < b.startedAt ? -1 : a.startedAt > b.startedAt ? 1 : a.key < b.key ? -1 : 1,
    )
  started.forEach((a, i) => {
    a.seq = i + 1
  })
}

/** The run's git state, with the uncommitted changes kept as `worktree.patch` when they fit. */
function gitState(input: AssembleInput, out: Artifacts): GitInfo | null {
  const git = input.git
  if (!git?.dirty) return git
  const patch = input.worktreePatch
  const state = { ...git, diffHash: patch ? sha256(patch) : git.diffHash }
  if (!patch) state.worktreePatchNote = git.worktreePatchNote ?? 'git could not produce a patch'
  else if (patch.length > WORKTREE_PATCH_LIMIT) {
    state.worktreePatchNote = `too large to keep (${patch.length} bytes)`
  } else {
    // Kept byte-exact so it applies; recording leaves it out if it looks like it holds a secret.
    out.files.set('worktree.patch', patch)
    state.worktreePatch = { path: 'worktree.patch', sha256: sha256(patch), bytes: patch.length }
  }
  return state
}

/**
 * The run's `spans.jsonl`: the spans of the run it resumes or retries, then this process's, each
 * span once.
 */
async function spansFile(
  stagingDir: string,
  previous: RunRecord | null | undefined,
  from: string | null | undefined,
  out: Artifacts,
): Promise<FileRef | null> {
  const read = (path: string) => readFile(path, 'utf8').catch(() => '')
  const before =
    previous?.spans && from ? await read(join(from, ...previous.spans.path.split('/'))) : ''
  const seen = new Set<string>()
  const lines: string[] = []
  for (const line of `${before}\n${await read(join(stagingDir, SPANS_FILE))}`.split('\n')) {
    if (!line.trim()) continue
    try {
      const { spanId } = JSON.parse(line) as { spanId?: unknown }
      if (typeof spanId !== 'string' || seen.has(spanId)) continue
      seen.add(spanId)
      lines.push(line)
    } catch {}
  }
  return lines.length ? out.add(SPANS_FILE, `${lines.join('\n')}\n`) : null
}

/** A retried run's git state as it ran, with its `worktree.patch` carried over byte-exact. */
async function keptGit(
  previous: RunRecord,
  from: string | null | undefined,
  out: Artifacts,
): Promise<GitInfo | null> {
  const ref = previous.git?.worktreePatch
  if (ref && from) {
    const bytes = await readFile(join(from, ...ref.path.split('/'))).catch(() => null)
    if (bytes) out.files.set(ref.path, bytes)
  }
  return previous.git
}

const byName =
  <T>(key: (x: T) => string) =>
  (a: T, b: T) =>
    key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0

function stackOf(input: AssembleInput, seen: Seen, judgeModel: string | null): Stack {
  const packages = packageVersions(input.enginePackages)
  return {
    reeval: input.reeval,
    node: process.versions.node,
    runtime: input.runtime,
    language: input.language,
    os: process.platform,
    arch: process.arch,
    images: [...seen.images.values()].sort(byName((i) => i.ref)),
    packages,
    harnesses: [...seen.harnesses.values()]
      .map((h) => {
        const resolvedModels = [...(seen.resolvedHarnesses.get(h.id) ?? [])].sort()
        return {
          ...h,
          resolvedModels,
          resolvedEffort: resolvedEffortOf(resolvedModels),
        }
      })
      .sort(byName((h) => h.id)),
    judge: {
      model: judgeModel,
      resolvedModels: [...seen.resolvedJudges].sort(),
      threshold: DEFAULT_THRESHOLD,
      version: judgeVersion(input.reeval, packages, judgeModel ?? ''),
    },
    context: [...seen.contexts.values()].sort(byName((c) => c.path)),
    fingerprintScope: FINGERPRINT_SCOPE,
  }
}

/** The judge's part of every cell's fingerprint, and the judge model's name (null for none). */
export function judgePart(
  config: RunContext['config'],
  reeval: string,
  enginePackages: Record<string, string>,
): { part: string; model: string | null } {
  const model = config.judge.model === undefined ? null : judgeModelName(config.judge.model)
  const part = sha256(
    JSON.stringify({
      model,
      threshold: DEFAULT_THRESHOLD,
      version: judgeVersion(reeval, packageVersions(enginePackages), model ?? ''),
    }),
  )
  return { part, model }
}

export async function assembleRun(input: AssembleInput): Promise<AssembledRun> {
  const { ctx, engine } = input
  const { config, runId, suite } = ctx
  const out = new Artifacts()
  const judgeModel = config.judge.model === undefined ? null : judgeModelName(config.judge.model)
  const configHash = sha256(
    JSON.stringify({
      include: config.include,
      agents: config.agents.map(withoutCaps),
      sandbox: withoutCaps(config.sandbox),
      environment:
        config.environment.length > 1 ? config.environment : (config.environment[0] ?? null),
      trials: config.trials,
      env: config.env,
      judge: withoutCaps(config.judge),
      timeoutMs: config.timeoutMs,
    }),
  )
  const seen = new Seen(input.sandbox)
  seen.retries = readRetries(ctx.stagingDir)
  const { part: judge } = judgePart(config, input.reeval, input.enginePackages)
  for (const e of engine.evals)
    await addTrial(e, ctx, seen, out, judge, input.previous, input.previousArtifacts)
  if (input.previous) {
    const have = new Set(
      [...seen.byEval.values()].flatMap((entry) => entry.trials.map((a) => a.key)),
    )
    for (const entry of input.previous.evals) {
      for (const a of entry.trials) {
        if (have.has(a.key) || !isCompletedTrial(a.outcome, a.error)) continue
        const stub: EngineEval = {
          id: entry.id,
          key: a.key,
          file: entry.file,
          group: entry.group,
          name: entry.name,
          trial: undefined,
          state: 'skipped',
          durationMs: a.durationMs,
          errors: [],
          formattedErrors: [],
          meta: undefined,
        }
        await addPreviousTrial(stub, a, seen, out, judge, input.previous, input.previousArtifacts)
      }
    }
  }
  const added = new Set([...seen.byEval.values()].flatMap((e) => e.trials.map((a) => a.key)))
  for (const l of input.leftOut ?? []) {
    if (added.has(l.key)) continue
    const [, ...names] = l.evalId.split(' › ')
    const stub: EngineEval = {
      id: l.evalId,
      key: l.key,
      file: l.file,
      group: names.slice(0, -1),
      name: l.name,
      trial: undefined,
      state: 'skipped',
      durationMs: 0,
      errors: [],
      formattedErrors: [],
      meta: undefined,
    }
    const was = previousTrial(input.previous, l.key)
    if (input.previous && was) {
      await addPreviousTrial(stub, was, seen, out, judge, input.previous, input.previousArtifacts)
    } else {
      await addTrial(stub, ctx, seen, out, judge, null, null, { cell: cellOfKey(l.cell), n: l.n })
    }
  }
  const evals = [...seen.byEval.values()]
  for (const entry of evals) {
    const before = input.previous?.evals.find((p) => p.id === entry.id)?.family
    if (!entry.family && before) entry.family = before
  }
  rollUp(evals)
  const families = familiesOf(
    evals,
    (id) =>
      seen.familyExcluded.get(id) ?? input.previous?.families?.find((f) => f.id === id)?.excluded,
  )
  sequence(evals)
  for (const e of evals) {
    const asked = input.answers?.evals.get(e.id)
    if (asked?.length) e.answers = asked.map((q) => withInput(e, q, out))
    else if (e.trials.length && e.trials.every((a) => seen.kept.has(a.key))) {
      // Every trial is the previous record's, so its pairwise answers still describe them.
      const before = input.previous?.evals.find((p) => p.id === e.id)?.answers ?? []
      const answers = []
      for (const q of before) {
        answers.push(
          q.input ? { ...q, input: await copyRef(q.input, input.previousArtifacts, out) } : q,
        )
      }
      if (answers.length) e.answers = answers
    }
    for (const a of e.trials) {
      const own = input.answers?.trials.get(a.key)
      if (own?.length) a.answers = own.map((q) => withTrialInput(e, a, q, out))
    }
  }

  const trials = evals.flatMap((e) => e.trials)
  const retried = input.retry && input.previous ? input.previous : null
  const stack = stackOf(input, seen, judgeModel)
  const spans = await spansFile(ctx.stagingDir, input.previous, input.previousArtifacts, out)
  const record: RunRecord = {
    kind: 'reeval-run',
    schemaVersion: SCHEMA_VERSION,
    runId,
    status: input.interrupted
      ? 'interrupted'
      : input.budgetReached
        ? 'budget'
        : input.leftOut?.some((l) => !l.done)
          ? input.previous?.status === 'budget'
            ? 'budget'
            : 'interrupted'
          : 'complete',
    startedAt: input.startedAt.toISOString(),
    endedAt: input.endedAt.toISOString(),
    durationMs: retried
      ? retried.durationMs +
        input.endedAt.getTime() -
        (input.retry?.startedAt ?? input.endedAt).getTime()
      : input.endedAt.getTime() - input.startedAt.getTime(),
    ...(retried && input.retry
      ? {
          retriedAt: [
            ...(retried.retriedAt ?? []),
            ...(!input.retry.resume
              ? [input.retry.startedAt.toISOString()]
              : input.retry.began
                ? [input.retry.began.toISOString()]
                : []),
          ],
        }
      : {}),
    author: input.author,
    git: retried ? await keptGit(retried, input.previousArtifacts, out) : gitState(input, out),
    ...(spans && { spans }),
    runner: input.runner,
    dependencies: retried ? retried.dependencies : { lockfiles: input.lockfiles },
    // The images, harnesses and context a retried trial saw are its cell's, which the retry
    // refuses to change; what ran them is the run's.
    stack: retried?.stack
      ? {
          ...retried.stack,
          images: stack.images,
          harnesses: stack.harnesses,
          judge: { ...retried.stack.judge, resolvedModels: stack.judge.resolvedModels },
          context: stack.context,
        }
      : stack,
    environments: [...seen.environments.values()].sort(byName((e) => e.name)),
    suite: suite ? suite.name : null,
    ...(input.invocation ? { invocation: input.invocation } : {}),
    plan: retried
      ? retried.plan
      : {
          evals: input.plan.evals,
          cells: input.plan.cells,
          trials: input.plan.trials,
          estimateMs: Math.round(input.plan.estimateMs),
          sandboxWarnings: input.plan.sandboxWarnings,
        },
    budget: Object.keys(input.plan.budget).length ? input.plan.budget : null,
    config: {
      sandbox: plannedSandboxes(input.plan.sandboxes, config.sandbox),
      environment: config.environment.map((e) => e.name).join(', ') || null,
      ...(config.trials !== undefined ? trialsOf(config.trials) : { trials: 1 }),
      judgeModel,
      threshold: DEFAULT_THRESHOLD,
      timeoutMs: config.timeoutMs,
      concurrency: input.ctx.concurrency,
      configHash,
    },
    cost: costOf(trials),
    artifacts: 'all',
    redaction: { version: 1 },
    summary: summaryOf(evals),
    evals,
    ...(families.length ? { families } : {}),
    ...secretWarningsOf(trials),
    ...(engine.unhandledErrors.length
      ? { errors: engine.unhandledErrors.map((e) => redactSecrets(e)) }
      : {}),
  }
  const final = await withCosts(foldCases(record))
  writeExports(final, config.exports, out)
  return { record: final, artifacts: out.files, moves: out.moves, copies: out.copies }
}

/** Each trial's trajectory in the config's `exports` formats, beside it. */
function writeExports(run: RunRecord, formats: ExportFormat[], out: Artifacts): void {
  if (!formats.length) return
  for (const trial of run.evals.flatMap((e) => e.trials)) {
    const path = trial.finalState.files.trajectory?.path
    const bytes = path && out.files.get(path)
    if (!bytes) continue
    const lines = parseTrajectory(Buffer.from(bytes).toString('utf8'))
    for (const format of formats) {
      const { file, render } = EXPORTERS[format]
      trial.finalState.files[format] = out.add(
        posix.join(posix.dirname(path), file),
        render(run, trial, lines),
      )
    }
  }
}
