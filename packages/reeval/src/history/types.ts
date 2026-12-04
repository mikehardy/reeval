import type { OracleCellMeta, OracleCheckRecord } from '../oracle/types.ts'
import type {
  AssertionRecord,
  CaptureStep,
  Cell,
  CostTotal,
  CostUsd,
  DecisionUseSpend,
  EgressRecord,
  EnvironmentRecord,
  EvalCompareMeta,
  EvalSource,
  ExcludedPair,
  ExecTry,
  FileChange,
  GateResult,
  GradeRecord,
  JudgeArtifactRef,
  KeptWorkspace,
  McpStartup,
  Observation,
  Outcome,
  PhaseTimings,
  QuestionAnswer,
  ResolvedJudgeStateOptions,
  Revision,
  SandboxBase,
  SandboxWarning,
  ServeRecord,
  ServiceRecord,
  SetupProcess,
  Snapshot,
  StartRetry,
  SubagentUsage,
  TimeSplit,
  TokenUsage,
  TrialError,
  TrialFailure,
  TrialImage,
  TrialResources,
  TurnStatus,
  VmImage,
  WebEventType,
} from '../types.ts'
import type { CellEffort } from '../view/effort.ts'

/**
 * One path the trial's workspace diff changed. Optional line counts come from
 * `splitPatch` on the uncapped patch at record time; older records omit them.
 */
export type ChangedFile = FileChange & {
  count?: number
  added?: number
  removed?: number
  lockfile?: boolean
}

/** Bumped only for a change that can't be additive, with a migration in `MIGRATIONS` (src/view/record.ts). */
export const SCHEMA_VERSION = 4

export type ArtifactLevel = 'all' | 'evidence' | 'failures' | 'none'
export type RecordMode = 'manual' | 'ci' | 'always'
export type ExportFormat = 'atif'

/** `path` is relative to the run's artifact directory; `sha256` is of the bytes on disk. */
export type FileRef = { path: string; sha256: string; bytes: number }

export type RunDebug = {
  /** `requests`: each trial's `requests.ndjson`; `all`: its `debug.log` and `trace.ndjson` too. */
  level: 'requests' | 'all'
  files: FileRef[]
  /** Files left out because the secret scan found something in them, with what it found. */
  dropped?: Array<{ path: string; note: string }>
}

/** A generic trial file from `c.capture()`. */
export type ArtifactRef = FileRef & {
  name: string
  mediaType: 'image/png'
  /** Set when the file came from `c.capture()`. */
  capture?: {
    port: number
    path: string
    /** The live window, never the string `'full-page'`. */
    viewport?: { width: number; height: number }
    /** Saved PNG used `captureBeyondViewport`. */
    fullPage?: boolean
    /** Goal strings only; wait beats omitted. */
    instructions?: string[]
    use?: { model: string; moves: number }
    /** The HTTP status of the page's document, after redirects; absent when no response came. */
    status?: number
    /** How many uncaught exceptions and unhandled rejections the page had; absent when none. */
    pageErrors?: number
    /** How many console error messages the page logged; absent when none or on older records. */
    consoleErrors?: number
    /** `artifacts/<name>.capture.json` beside the PNG: what the browser saw, a `CapturePage`. */
    page?: FileRef
    /** Set on the screenshot taken as one of the capture's instructions ended. */
    step?: CaptureStep
  }
}

export type GitInfo = {
  /**
   * The commit the run executed at: HEAD when `reeval run` started. The later commit that adds the
   * history file is a different, descendant commit.
   */
  sha: string
  branch: string | null
  /** Uncommitted changes, outside the `.reeval/` directory and the history folder, when the run started. */
  dirty: boolean
  /** sha256 of the uncommitted changes (tracked and untracked, as a binary patch), when dirty. */
  diffHash: string | null
  /**
   * Those changes are stored as the `worktree.patch` file in the artifact directory. Applying it
   * to `sha` reproduces the workspace.
   */
  worktreePatch: FileRef | null
  /**
   * This explains why a dirty run has no `worktree.patch` file: it was too large, `artifacts` was
   * `'none'`, or it looked like it held a secret (then where, and which rule, never the value).
   */
  worktreePatchNote: string | null
  commitTime: string
  shallow: boolean
  /** The `origin` URL with any credentials removed. */
  remote: string | null
}

export type RunnerInfo =
  | {
      kind: 'ci'
      provider: string
      runUrl: string | null
      attempt: number | null
      /** The pull request a CI run built, when the provider says (GitHub Actions). */
      pr: { number: number | null; baseRef: string | null } | null
    }
  | { kind: 'local'; hostHash: string }

/** One failed judge try that was retried, and the backoff before the next. */
export type JudgeRetry = { error: string; delayMs: number }

export type JudgmentRecord = {
  question: string
  verdict: 'pass' | 'fail'
  score: number
  threshold: number
  model: string
  /** The model id the provider says served the call, when it reports one. */
  resolvedModel?: string
  /** The gateway from the config's `gateway` list the call went through; unset without one. */
  gateway?: string
  /** The upstream provider the gateway says served the call (OpenRouter's); unset when it names none. */
  upstream?: string
  /** What the gateway says the call cost, in US dollars (OpenRouter's `usage.cost`); unset when it names none. */
  costUsd?: number
  /** The call's tokens; unset when the provider reported none, and for the fake judge. */
  usage?: TokenUsage
  /** `costUsd` as reported, else the call's tokens at the judge model's list price; unset when neither is known. */
  cost?: CostUsd
  /**
   * `<index>:<sha256(question) prefix>`: the same question at the same place in the evaluation, so a
   * verdict can be followed across runs (and an edited question starts a new series). `<index>`
   * is the call's place among the trial's judge calls, counting calls that failed,
   * whichever finishes first.
   */
  key: string
  /** The label an older reeval's judge call set; optional on older records. */
  label?: string
  /**
   * The `toPass` assertion label of an older reeval that consumed this verdict, when the trial
   * linked them; optional on older records.
   */
  assertion?: string
  /** Transient provider errors retried before this verdict, with the backoff before each retry. */
  retries?: JudgeRetry[]
  /** Captures this call sent the judge as file parts, when any. */
  artifacts?: JudgeArtifactRef[]
}

export type TrialFiles = {
  /** Each environment setup step's command, exit code, duration, and output. */
  setupLog?: FileRef
  trajectory?: FileRef
  /** Unnormalized harness stream parts, only with `REEVAL_RAW_TRAJECTORY=1`. */
  rawTrajectory?: FileRef
  diff?: FileRef
  judgeInput?: FileRef
  /** The trial as a Harbor ATIF trajectory, with the config's `exports: ['atif']`. */
  atif?: FileRef
  /** `execs.jsonl`: each foreground `c.exec`'s result, one `ExecLine` per call in call order. */
  execs?: FileRef
  /** `decisions.jsonl`: each `c.decide` call, one `DecisionRecord` per call in call order. */
  decisions?: FileRef
  /** `workspace.tar.gz`: the final workspace, gzipped (see `TrialRecord.workspace`). */
  workspace?: FileRef
  /** `workspace.json`: the `WorkspaceManifest` of `workspace`. */
  workspaceManifest?: FileRef
}

/** What the trial left behind: changed workspace paths, sidecar files, and captured artifacts. */
export type FinalState = {
  /**
   * Files under a dependency directory, such as the `node_modules/` directory or `.venv/`
   * directory, collapse to one entry with `count`. Optional `added` / `removed` come from the
   * uncapped patch at record time; `lockfile` marks dependency lockfiles excluded from line totals.
   */
  changedFiles: ChangedFile[]
  /** Sidecar files beside the run record for this trial. */
  files: TrialFiles
  /**
   * PNGs from `c.capture()`, under the `artifacts/<name>.png` path, then the page as each of its
   * instructions ended, `artifacts/<name>.step-<n>.png`, kept when the capture fails too.
   */
  artifacts: ArtifactRef[]
  /** Each service's log, redacted, at `services/<name>.log`; unset when the eval has no services. */
  serviceLogs?: FileRef[]
}

/** A line of a trial's `execs.jsonl`: one foreground `c.exec`, its output masked. */
export type ExecLine = {
  command: string
  /** The `label` it was given. */
  label?: string
  /** Its last try's exit code. */
  exitCode: number
  /** Its last try's output, its head and tail kept past 128 KiB. */
  stdout: string
  stderr: string
  /** Over all its tries. */
  durationMs: number
  /** How many `c.send` turns had ended when it ran; absent on records older than it. */
  turn?: number
  /** The `retries` it was given, when more than 0. */
  retries?: number
  /** Every try's exit code and duration, in order, when it was given `retries`. */
  tries?: ExecTry[]
}

/** A trial's kept workspace and its manifest, in its directory. */
export const WORKSPACE_ARCHIVE = 'workspace.tar.gz'
export const WORKSPACE_MANIFEST = 'workspace.json'
/**
 * The most a trial keeps beside its record: its kept workspace, compressed, and its observed
 * values too large to stay in the record.
 */
export const WORKSPACE_LIMIT = 100 * 2 ** 20
/** The most a kept workspace may be uncompressed, the snapshots' cap. */
export const WORKSPACE_RAW_LIMIT = 200 * 2 ** 20
/** The most an observed value's masked JSON may be and stay in the record; a larger one is a file. */
export const OBSERVATION_INLINE = 4096
/** The most a run's kept workspaces may add up to; a trial past it keeps none. */
export const RUN_WORKSPACE_LIMIT = 5 * 2 ** 30

/** A trial's `workspace.json`: each entry of its `workspace.tar.gz`, as kept. */
export type WorkspaceManifest = {
  schemaVersion: 1
  /** Regular files and symbolic links, sorted by path. */
  files: WorkspaceFile[]
}

export type WorkspaceFile = {
  /** Relative to the workspace, with `/` separators. */
  path: string
  /** sha256 of its content as kept (masked); of a symbolic link's target. */
  sha256: string
  /** Its content's size; a symbolic link's target's length. */
  bytes: number
  /** Set on a file anyone may execute. */
  executable?: true
  /** A symbolic link's target. */
  target?: string
}

export type ContextFile = { path: string; sha256: string }

/** An upstream provider behind a gateway, and how many of the trial's calls it served. */
export type UpstreamCount = { provider: string; calls: number }

/**
 * A brokered secret's placeholder sent where its value isn't swapped in: to a host the secret
 * isn't brokered to (`host_not_allowed`), or to one of its hosts over plain HTTP (`plain_http`).
 * The request went on with the placeholder, never the value.
 */
export type SecretWarning = {
  /** The host variable the secret's value came from. */
  secret: string
  host: string
  reason: 'host_not_allowed' | 'plain_http'
}

/** An infra error a trial ended with before it ran again, and when that try started. */
export type TrialRetry = { error: TrialError; at: string | null }

export type TrialRecord = {
  /**
   * `<eval key> # <cell key>#<n>`, or `<eval key> [<case>] # <cell key>#<n>` on an eval with
   * `cases`: unique in the run.
   */
  key: string
  /** `<cell key>#<n>`, or `<cell key>#<case>#<n>` on an eval with `cases`: unique in its evaluation. */
  id: string
  /** The cell's key; see `EvalEntry.cells`. */
  cell: string
  /** The case's key, on an eval with `cases`; see `EvalEntry.cases`. */
  case?: string
  /** Run number within the cell, from 1. */
  n: number
  /**
   * In a `trials: { bestOf }` cell: `added` when it ran past the majority's first trials (the
   * earlier ones split, or an infra error left them short), `skipped` when it didn't run because
   * the earlier ones already had a majority. Unset on the trials that always run.
   */
  bestOf?: 'added' | 'skipped'
  /** Start order across the run, from 1; null for trials that never started. */
  seq: number | null
  startedAt: string | null
  /** The image the container started from, in `stack.images`; null when the sandbox doesn't start from an image. */
  imageId: string | null
  /**
   * The image a `tart()` trial's VM was cloned from, with the digest Tart had for it. Absent in
   * other sandboxes, and in trials that didn't reach their sandbox.
   */
  vmImage?: VmImage
  /**
   * The saved image a trial on `boat()` ran in: the snapshot its VM started from and the image
   * its container ran. Absent in other sandboxes, and in trials that didn't reach their sandbox.
   */
  sandboxBase?: SandboxBase
  /**
   * The container or VM the trial ran on and the CPU, memory and disk it used there, measured
   * out of the agent's reach: a container's from a sibling container, a VM's as root
   * (`TrialResources`). Absent on the fake sandbox, which runs on the host, and in trials that
   * didn't reach their sandbox.
   */
  resources?: TrialResources
  /** Names of the variables and secrets set in the sandbox, and the brokered ones; never values. */
  env: { vars: string[]; secrets: string[]; brokered: string[] }
  /** Skills, rules, and MCP config visible to the agent in its sandbox, by content hash. */
  context: ContextFile[]
  /** The egress policy and, when the sandbox records it, the hosts contacted and refused; null if it never ran. */
  egress: EgressRecord | null
  /**
   * Each brokered secret whose placeholder the trial sent where its value isn't swapped in, once
   * per host and reason; absent when there's none. The egress gateway reads a request's headers,
   * path and query for it, on a connection it decrypts or plain HTTP.
   */
  secretWarnings?: SecretWarning[]
  /**
   * The models served by the harness's API calls, as observed by the egress gateway. Values may
   * come from requests or responses and include reported effort; null when no model was named or
   * recorded. The gateway reads the request URL for Antigravity, Goose, pi, and OpenCode providers
   * whose path names the model, so a request for `<model>-low` records `<model>`, and the API
   * response for Codex, Grok Build, and every other OpenCode provider. Null for Cursor and Claude
   * Code, whose API requests name no model.
   */
  servedModels: string[] | null
  /**
   * The models the harness's successful API calls asked for, when nothing named the one that
   * served them (fx on Vercel AI Gateway with a Gemini model): the agent's word, not the
   * gateway's, so never part of `servedModels`. Absent when there's none.
   */
  askedModels?: string[]
  /**
   * The upstream providers a gateway said served the harness's own API calls (OpenRouter's
   * `provider`), each with how many it served, in the order first seen; more than one means the
   * gateway spread or failed the calls over between them. Absent when the gateway names none.
   */
  upstreams?: UpstreamCount[]
  /**
   * What a gateway said the harness's own API calls cost, in US dollars, summed (OpenRouter's
   * `usage.cost`, plus `cost_details.upstream_inference_cost` on a BYOK key, where `cost` is only
   * OpenRouter's fee); absent when it names none.
   */
  reportedCostUsd?: number
  /**
   * The reasoning effort reeval asked the harness for: the factory's
   * (`claudeCode({ effort: 'high' })`), or `medium` where it set none and the harness and model
   * take one; null when reeval asked for none, leaving the CLI's own default. Fast is not
   * this.
   */
  effort: string | null
  /**
   * The reasoning effort the harness's API said it ran at, from `servedModels` or
   * each turn's `model` (`medium` from `gpt-5.6-luna[effort=medium]`); null when those
   * labels name none. Fast (`[fast=true]`) is not this.
   */
  servedEffort: string | null
  outcome: Outcome
  error: TrialError | null
  /**
   * What the eval's task threw that failed the trial (`kind: 'task'`): an `EvalError`'s
   * `reason` and `meta`, or another error's message as `reason` with its class in `name`; `turn`
   * is how many turns it had sent then, and `stack` the error's stack. `error` is the same
   * failure, as `assertion`. Absent when the task didn't throw, or what it threw was a failed
   * `expect` of an older reeval, a timeout, a cancel or an infra error.
   */
  failure?: TrialFailure
  /**
   * True when the eval body read `turn.status` (so a mid-turn error was intentional). False when a
   * turn errored and the body never inspected status. Absent on older records; the report then
   * applies the same reclassification rule from `turns[].status === 'error'`.
   */
  turnStatusRead?: boolean
  durationMs: number
  /**
   * `text` is the agent's final message, cut at 8 KB; the whole of it is in the `trajectory.jsonl`
   * file.
   * `mcpStartup` times each stdio MCP server's start in the turn (`McpStartup`).
   * `reasoningMs` is how long the turn's reasoning took, null when the harness can't time it.
   */
  turns: Array<{
    prompt: string
    status: TurnStatus
    startedAt: string
    durationMs: number
    text: string
    /**
     * Tokens the turn used, its subagents' included (each subagent's are in `subagents`); null
     * when the harness reports none. A record from before reeval counted them has no
     * `subagentUsage`: its Claude Code turns that spawned subagents count the agent's own only.
     */
    usage: TokenUsage | null
    /**
     * The agent's own tokens, its subagents' left out; null when the harness reports only a
     * total it can't split. Absent when the turn spawned no subagent.
     */
    agentUsage?: TokenUsage | null
    /**
     * Whether `usage` counts the turn's subagents: `counted` (every one), `missing` (some
     * subagent's tokens couldn't be read, or it was still running when the turn ended, so
     * `usage` is a lower bound) or `unknown` (the harness doesn't say whether its total counts
     * them). Absent when the turn spawned no subagent.
     */
    subagentUsage?: SubagentUsage
    /** The model the harness says served the turn; null when it reports none. */
    model: string | null
    /**
     * Served model for the turn (harness label, else gateway), optional on older records. Same as
     * `model` when the harness reported one.
     */
    servedModel?: string | null
    /** Reasoning effort from the served-model label (`[effort=…]`); optional on older records. */
    servedEffort?: string | null
    /** Classified mid-turn error kind when `status === 'error'`; optional on older records. */
    errorKind?: 'transport' | 'config'
    /**
     * What the harness says the turn cost (Claude Code, pi), else its tokens at the list price of
     * its model (or the cell's); unset when neither is known.
     */
    cost?: CostUsd
    /**
     * The tokens of each of the turn's main model calls (not its `side` ones) whose response the
     * egress gateway read, in order, so an estimated `cost` prices a call whose prompt is over its
     * model's long-prompt threshold at that tier. Absent when the gateway read none.
     */
    callUsage?: TokenUsage[]
    /** Event types the harness can't report; see `Turn.unreported`. */
    unreported: WebEventType[]
    /** The turn's first error, such as a provider's billing or auth error, cut at 1 KB; else null. */
    error: string | null
    /** Each stdio MCP server start during the turn; see `McpStartup`. */
    mcpStartup?: McpStartup[]
    /**
     * Milliseconds the agent spent reasoning in the turn, the sum of the reasoning blocks its
     * harness streamed; null when that's unknown: the harness can't time its reasoning (Codex's
     * arrives whole, Antigravity's never), or the turn used reasoning tokens with no reasoning
     * block, or had no block and no usage saying it used none, or never finished. Absent in
     * records from before reeval recorded it, where a 0 on a real harness reads as an unknown
     * `activity.reasoningMs`, and on the fake harness's finished turns, whose blocks are its
     * script's.
     */
    reasoningMs?: number | null
    /**
     * Where the turn's time went: its model calls, tool calls, the background jobs it waited on,
     * and the rest, summing to `durationMs` (`TimeSplit`). Absent in records from before reeval
     * split it.
     */
    timeSplit?: TimeSplit
  }>
  /**
   * The turns' `timeSplit` added up, its `modelMs` null when any turn's is. Absent when no turn
   * has one.
   */
  timeSplit?: TimeSplit
  /** Tokens across the trial's turns; null when the harness reported none. */
  usage: TokenUsage | null
  /**
   * The subagents the agent spawned, in spawn order. Their events are in `trajectory.jsonl`,
   * each tagged `subagent` with the entry's `id`. Absent when it spawned none.
   */
  subagents?: SubagentRecord[]
  /**
   * The gateway's billed `reportedCostUsd`, else the turns' costs added up; unset when a turn with
   * tokens has none.
   */
  cost?: CostUsd
  /**
   * Tokens the capture vision loop used. Infrastructure only: never included
   * in `usage`, effort, compare, or lift.
   */
  captureUse?: { model: string; moves: number; usage: TokenUsage | null }
  /**
   * What the trial's `c.decide()` calls used, apart from the agent's `usage` and `cost`. The
   * calls are `files.decisions`, and each is a `decision` line in trajectory.jsonl too.
   */
  decisionUse?: DecisionUseSpend
  timings: PhaseTimings
  /**
   * Counts from the trajectory, so the trial's activity is available without reading the trajectory. `webSearches` includes refused searches.
   * `fileEdits` counts edit tool calls, so a shell edit isn't one; `changedFiles` has what the workspace diff shows changed.
   * `reasoningMs` is null when some turn's reasoning time is unknown, so a 0 is always a measurement.
   */
  activity: {
    tools: number
    /**
     * The agent's model calls (LLM round-trips): the egress gateway's `main` model calls, else
     * the turns' steps on a harness whose steps are model calls (Claude Code, Antigravity, pi).
     * Null when neither counts them, such as on Cursor, which sends a whole turn over one stream,
     * and in records from before reeval counted them.
     */
    llmCalls: number | null
    /**
     * The trajectory's `file-edit` events: calls to the agent's file-editing tools, a Claude Code
     * subagent's included. A file the agent changed from the shell, or through a subagent whose
     * calls its harness doesn't stream (Cursor's `task`, Codex's `spawn_agent`), isn't counted:
     * `changedFiles`, from the workspace diff, has every file the trial changed.
     */
    fileEdits: number
    /** Every `web-search` event, including refused ones. Null when a turn with none couldn't report them (`unreported`). */
    webSearches: number | null
    webFetches: number | null
    /**
     * The turns' `reasoningMs` added up; null when any turn's is unknown, so a 0 is a
     * measurement, never a harness that doesn't report it.
     */
    reasoningMs: number | null
    /** Trajectory tool events with `stalled: true` (long shell or edit). */
    stalledTools: number
    /** Longest tool `durationMs` in the trajectory; null when none reported a duration. */
    maxToolMs: number | null
  }
  judgements: JudgmentRecord[]
  /**
   * Harness session starts that didn't become ready within `startTimeout`, or failed on a transient
   * error (a 5xx or a network error), and were started again (at most one).
   */
  startRetries?: StartRetry[]
  /**
   * The infra errors this trial ended with before `reeval run --retry-errors` or `--resume` ran
   * it again, oldest first: each `{ error, at }`, `at` being when that try started (null when it
   * never did). The trial's own `outcome` and `error` are its last try's. Absent when it never
   * ran again.
   */
  retries?: TrialRetry[]
  /**
   * Processes the setup steps left running in a Docker sandbox with a `to: 'checks'` secret
   * without `hosts` in their environment, so they hold its real value while the agent works and
   * the agent, as the same user, can read it from them. Found by the secret's variable name, so a
   * copy under another name or in a command's arguments isn't. At most 20, each
   * `{ command, secrets }`: its command line, masked and cut at 200 characters, and those secrets'
   * names. Absent when there were none.
   */
  setupProcesses?: SetupProcess[]
  /**
   * Copies of the trial's workspace in its directory in `.reeval/runs` on the machine that ran
   * it (never in the history folder), in the order taken: `turn-<n>` after each `c.send` with
   * `snapshot: 'turns'`, then `final` after the checks. Each has its form, path and size, its
   * file count, the directories left out by name, the files whose secret-looking values were
   * masked and the binary ones left out for holding one, or why it wasn't taken. Absent with
   * `snapshot: false`, and when the sandbox was gone first (a timeout or a cancel).
   */
  snapshots?: Snapshot[]
  /**
   * The workspace as the trial left it, after its checks: every file git doesn't ignore, but
   * those under a directory left out by name, in `files.workspace` with its manifest in
   * `files.workspaceManifest`, secret-looking values masked. Its file count and compressed size,
   * the directories left out, the files masked and those left out for holding a secret, or why it
   * wasn't kept. Absent when the trial started no sandbox or was cut short first.
   */
  workspace?: KeptWorkspace
  /**
   * Each `c.serve` call that listened, in call order: `{ command, port, portEnv, detected,
   * address, readyMs }`. `port` is where it listens; `detected` is true when that isn't the
   * `PORT` it was given (`portEnv`), so reeval took the one port that started listening after
   * the command did. Absent when the trial served nothing.
   */
  serves?: ServeRecord[]
  /**
   * Each declared service that started and was ready, in start order: `{ name, image, digest,
   * startedAt, readyMs, stoppedBy }`. Absent when the eval declares no service.
   */
  services?: ServiceRecord[]
  /**
   * Each foreground `c.exec`: its last try's exit code, and `durationMs` over all its tries. With
   * `retries`, `tries` has each try's `{ exitCode, durationMs }` and the log each try's output.
   */
  checks: Array<{
    command: string
    /** The `label` it was given. */
    label?: string
    exitCode: number
    durationMs: number
    /** How many `c.send` turns had ended when it ran; absent on records older than it. */
    turn?: number
    log?: FileRef
    /** The `retries` it was given, when more than 0: it could run `retries + 1` times. */
    retries?: number
    /** Every try, in order, when it was given `retries`; its log has each try's output. */
    tries?: ExecTry[]
  }>
  /** An older reeval's `expect` and `expect.require` matcher calls that settled, in call order; unset with none. */
  assertions?: AssertionRecord[]
  /** Final workspace state, sidecar files, and captured artifacts for this trial. */
  finalState: FinalState
  /**
   * Each `c.observe(name, value)` the trial made, one per name in first-call order with its last
   * value; unset without any. They annotate: `outcome` never depends on them.
   */
  observations?: Observation[]
  /**
   * Each of the eval's `graders`, in the order the eval lists them; unset when it has none or none
   * ran. They run once the task returns, never after a throw, a timeout, a cancel or an infra
   * error.
   */
  grades?: GradeRecord[]
  /**
   * The id of the newest `reeval regrade` that changed this trial's grades, score or outcome,
   * which the fields here read as; unset when none did. Readers set it; `reeval regrade` never
   * rewrites the record.
   */
  regraded?: string
  /**
   * In [0, 1]: the scored grades' mean, weighted by `weight`; 0 when the task threw, an older
   * reeval's `expect` failed or a required grader scored under 1; 1 when the task returned and nothing scored.
   * `outcome` is `pass` when it reaches the eval's target's threshold (1 without one). Unset on a
   * timeout, a cancel or an infra error. Records from before it read 1 for a pass, 0 for a fail.
   */
  score?: number
  /** Oracle verification outcome for an oracle trial; absent on agent trials. */
  oracleCheck?: OracleCheckRecord
}

/**
 * How a cell's or an eval's counted trials scored, each null when none counted. With `cases`,
 * a cell's are the means of its cases', and an eval's are the means of its target's cells' (the
 * variants on a compare, else every cell).
 */
export type ScoreSummary = {
  /** The trials' mean score. */
  meanScore: number | null
  /** pass@k: 1 when a trial passed, else 0. */
  passAtK: number | null
  /** pass^k: 1 when every trial passed, else 0. */
  passHatK: number | null
}

export type EvalEntry = {
  /** `file › group › … › name`, as shown. */
  id: string
  /** Used to match an evaluation across runs; equal to `id`. */
  key: string
  /** Directory name inside the artifact directory, from `key`. */
  slug: string
  file: string
  group: string[]
  name: string
  /** Results are comparable only when fingerprints match. */
  fingerprint: string
  /**
   * The evaluation file, by content hash: where the evaluation lives. Records from before `source`
   * also list the local files it imported, and were fingerprinted over them.
   */
  sources: Array<{ path: string; sha256: string }>
  /**
   * Hashes of what the `sources` fingerprint part covers but `revision`: the eval's body, its
   * case data and its options with its groups'. Unset on records from before it.
   */
  source?: EvalSource
  /** The eval's `revision`, part of the `sources` fingerprint part; unset when it sets none. */
  revision?: Revision
  tags: string[]
  /** The baseline environment, when the evaluation uses `compare`. */
  compare?: EvalCompareMeta
  /**
   * Over gated cells, the outcome is `fail` if any failed, else `infra_error` if any is (a cell is
   * `infra_error` only when nothing counted), else `skipped` if all were, else `pass`. An ungated
   * cell's failures don't fail the evaluation. With `cases`, a cell's outcome is over every case.
   */
  outcome: Outcome
  /**
   * In records from before an eval with `cases` was one entry, `family` on a case whose
   * `gate: { passRate }` its family held over the mean of its cases. Never written now: see
   * `CaseRecord.verdict`.
   */
  verdict?: 'family'
  /** A placeholder (Python's `evaluate.todo` or `group.todo`): it never runs, and its outcome is `skipped`. */
  todo: boolean
  /** Minimum composite score for a trial to pass. */
  minScore: number
  /** Whether any gate can fail the run for this evaluation. */
  gated: boolean
  /** Evaluated gate results for this evaluation, with provenance (`eval` or `suite`). */
  gates: GateResult[]
  /** Over the gated cells; filled from `pass` and `fail`. */
  scores?: ScoreSummary
  /**
   * Declared not to run: `skip` on its `defineEval`, or in Python `evaluate.skip`, inside a
   * `group.skip`, or left out by an `.only` in its file. Its outcome is `skipped`. Unset otherwise, so in a run that isn't `complete` a skipped
   * eval with neither `todo` nor `skip` hasn't run yet. Unset on records from before it.
   */
  skip?: true
  /** pass@1, pass / (pass + fail), over the gated cells' trials; infra errors and skips excluded. */
  passRate: number | null
  cells: CellRecord[]
  trials: TrialRecord[]
  /**
   * Eval-level report-only questions answered once after all trials complete using read-only tools
   * (either `mode: 'freeform'` or blinded order-swapped `mode: 'pairwise'`). Never changes `outcome`
   * or `passRate`. Each answer's `trace` points to `<eval-slug>/questions/<n>.json` with the full
   * prompt and tool-call trace (secrets masked); unset when artifacts were not kept.
   */
  answers?: QuestionAnswer[]
  /**
   * In records from before an eval with `cases` was one entry, set on each case, which was an
   * entry of its own. Never written now; reading such a record folds the cases into one entry.
   */
  family?: { id: string; name: string; case: number; cases: number }
  /**
   * The environments (and harnesses) `where` left out, one entry per case and environment,
   * including those of a case it left out everywhere; unset when none.
   */
  excluded?: ExcludedPair[]
  /**
   * An eval with `cases`: each case that has trials in this run, in list order, with its own
   * cells. `cells` and `trials` are over every case. Unset without cases.
   */
  cases?: CaseRecord[]
  /** With `cases`: how many the list has, `cases` holding those with trials in this run. */
  caseCount?: number
  /**
   * With `cases` and `compare`: each variant cell against its baseline, paired by case. Its
   * `minLift` gates the lift's lower bound, and a lift below it fails the variant cell.
   */
  lifts?: FamilyLift[]
}

/** One case of an eval with `cases`, and how its trials went. */
export type CaseRecord = {
  /** The case's key: `nextjs` for the case keyed `nextjs`. */
  key: string
  /** Its place in the case list, from 0. */
  index: number
  /**
   * The name it ran under in a record from before an eval with `cases` was one entry, when that
   * isn't `<eval name> [<key>]` (a name template's, `fixes GH-101` for `fixes $id`).
   */
  name?: string
  /**
   * Display label (`caseName`): `adds a check [nextjs]` or a custom case name. Optional on older
   * records; readers derive it from `name` / `key` when absent.
   */
  label?: string
  /** `EvalEntry.source.case`: the hash of the case's data. */
  hash?: string
  /**
   * What the case did, over its own cells by each cell's gate. Under a `{ passRate }` gate, the
   * eval's cell gates on the mean over the cases, so `verdict` says this outcome decides nothing.
   */
  outcome: Outcome
  /** `family` when a cell's `{ passRate }` gate gates the mean over the cases, not this case. */
  verdict?: 'family'
  /** pass@1 over its gated cells' trials. */
  passRate: number | null
  fingerprint: string
  /** Its own cells: their trials are those with this `case`. */
  cells: CellRecord[]
  /** The environments (and harnesses) `where` left this case out of; unset when none. */
  excluded?: ExcludedPair[]
}

/** A 95% interval on a pooled rate or difference. */
export type FamilyInterval = {
  lo: number
  hi: number
  level: 0.95
  /**
   * `wilson` or `newcombe-paired`: one counted trial a case and side, so each case is one
   * Bernoulli trial (or pair). `t-cases`: several, so a t interval over the cases' mean scores, with
   * trials within a case never counted as independent.
   */
  method: 'wilson' | 'newcombe-paired' | 't-cases'
}

/** One cell's mean score over an eval's cases. */
export type FamilyRate = {
  /** The cell's key, the same in every case. */
  cell: string
  /** Cases with at least one counted trial in this cell. */
  cases: number
  /** Passes and counted trials over those cases. */
  pass: number
  counted: number
  /** The mean of the cases' mean scores; at one pass/fail trial a case, `pass / counted`. */
  rate: number
  interval: FamilyInterval
  /** The cell's `{ passRate }` gate: with cases it gates `rate`, not each case's score. */
  passRate?: number
  /** Set with `passRate`: `fail` when `rate` is below it. */
  outcome?: 'pass' | 'fail'
}

/** A cell's mean score over an eval's cases. */
export type CellRate = Omit<FamilyRate, 'cell'>

/**
 * `lift` / `drop`: the interval excludes 0. `noise`: it doesn't. `insufficient`: fewer than 6
 * discordant pairs (one trial a case) or 6 paired cases (several), where no test can decide.
 */
export type FamilyVerdict = 'lift' | 'drop' | 'noise' | 'insufficient'

/** One effort metric over an eval's paired cases. */
export type FamilyEffortMetric = {
  /** Cases with a value on both sides. */
  pairs: number
  /** The median over cases of the variant's per-case median, over the baseline's; null at 0. */
  ratio: number | null
  /** Wilcoxon signed-rank over the per-case differences; null when every difference is 0. */
  p: number | null
  /**
   * `insufficient` below 6 non-zero differences, where the exact test can't reach 0.05. `fewer`
   * and `more` are the test's direction (which side's differences rank higher), not the median's.
   */
  verdict: 'fewer' | 'more' | 'noise' | 'insufficient'
}

/** The variant's effort against the baseline's, paired by case. */
export type FamilyEffort = {
  tools: FamilyEffortMetric
  agentMs: FamilyEffortMetric
  /** Over the cases where every counted trial reported usage; omitted when none did. */
  tokens?: FamilyEffortMetric
}

/** A variant cell against its baseline over an eval's cases, paired by case. */
export type FamilyLift = {
  /** The variant cell's key. */
  variant: string
  /** The baseline cell's key. */
  vs: string
  /** Cases with counted trials on both sides. */
  pairs: number
  /** The mean of the paired cases' mean scores on each side. */
  variantRate: number
  baselineRate: number
  /** Set at one trial a case and side: pairs where only one side passed. */
  discordant?: { variantOnly: number; baselineOnly: number }
  /** Variant minus baseline, from -1 to 1. */
  points: number
  interval: FamilyInterval
  /** McNemar's exact p (one trial a case), else Wilcoxon signed-rank over the cases. */
  p: number | null
  /** The interval spans 0. */
  withinNoise: boolean
  verdict: FamilyVerdict
  /** The compare's `minLift`: with cases it gates this lower bound, not each case's. */
  minLift?: number
  /** `fail` when `interval.lo` is below `minLift`. */
  outcome: 'pass' | 'fail'
  effort?: FamilyEffort
}

/**
 * In records from before an eval with `cases` was one entry: the eval over its cases, each case
 * an entry of its own. Reading such a record folds it into the eval's `cases`, `lifts` and each
 * cell's `rate`.
 */
export type FamilyRecord = {
  /** `file › group › … › template`. */
  id: string
  file: string
  group: string[]
  /** The name template, for example `fixes $id`. */
  name: string
  /** Cases in the list. */
  cases: number
  /**
   * Cases with a trial that ran (not skipped) in this run; fewer when a filter or tag left
   * some out, or an interrupted run or a filtered resume hasn't run them yet.
   */
  ran: number
  /** One per cell. */
  rates: FamilyRate[]
  /** One per variant cell, with `compare`. */
  lifts: FamilyLift[]
  /**
   * Every case and environment (and harness) pair `where` left out, including those of a case it
   * left out everywhere, which has no evaluation; unset when none.
   */
  excluded?: ExcludedPair[]
  /**
   * `fail` when a lift is below its `minLift` or a rate below its `passRate`. A case still fails
   * on its own under an `all` gate.
   */
  outcome: 'pass' | 'fail'
}

/** A variant cell's mean score against the baseline's, on the same harness and sandbox. */
export type Lift = {
  /** The baseline cell's key. */
  vs: string
  /** Passes out of counted trials (passes and fails) on each side. */
  baseline: { pass: number; counted: number }
  variant: { pass: number; counted: number }
  /** The variant's mean score minus the baseline's, from -1 to 1. */
  points: number
  /** 95% interval on the difference, by Newcombe's hybrid score method from two Wilson intervals. */
  interval: { lo: number; hi: number; level: 0.95; method: 'newcombe-wilson' }
  /** The interval spans 0: the trials can't tell the variant from the baseline. */
  withinNoise: boolean
  /** Set when the compare has a `minLift`; the cell fails when `interval.lo` is below it. */
  minLift?: number
}

/** Each input of a cell fingerprint, hashed on its own, so a change can be named. */
export type FingerprintParts = {
  /** Over `EvalEntry.source` and `EvalEntry.revision`; on records from before them, over `EvalEntry.sources`. */
  sources: string
  /** Over the harness descriptor, less concurrency caps. */
  harness: string
  environment: string | null
  /** The Docker image's id, or the digest of the image a `tart()` VM was cloned from. */
  image: string | null
  agentCli: string | null
  /** Over the judge's model, threshold and version. */
  judge: string
  /** Over the trial's context files. */
  context: string
  /** The gateway its model calls went through; unset on `direct`, each provider's own key. */
  gateway?: string
  /**
   * The cell's gate (`none`, `passRate 0.5`); unset on the default `all`. Compare reads a change
   * in it as a policy change, not a reason the runs can't be compared.
   */
  gate?: string
  /**
   * The score each trial passes at under a `regression()` or `capability()` target; unset at 1
   * and under an older record's `metric`, whose threshold is its gate's.
   */
  threshold?: string
}

/** The agent a cell ran: its id, harness kind, and configured model. */
export type CellAgent = {
  /** Agent identifier (`<harness>:<model>` or custom `id`). */
  id: string
  /** Harness kind (e.g. `claude-code`, `cursor`, `codex`, `fake`). */
  harness: string
  /** Configured model id, or null when unset. */
  model: string | null
}

/** Per-cell pass and effort metrics, separating passing trials from all counted trials. */
export type CellMetrics = {
  /** pass / (pass + fail); null when nothing counted. */
  passRate: number | null
  /** Unbiased pass@k for standard k values (`1`, `3`, `5`, `10`) where `k <= counted`. */
  passAtK: Record<string, number>
  /** pass^k: 1 when every counted trial passed, 0 when any failed, null when nothing counted. */
  passHatK: number | null
  /** Median model calls across counted trials; null when unreported or nothing counted. */
  steps: number | null
  /** Median model calls across passing trials; null when no trial passed or unreported. */
  passingSteps: number | null
  /** Median tool calls across counted trials; null when nothing counted. */
  toolCalls: number | null
  /** Median tool calls across passing trials; null when no trial passed. */
  passingToolCalls: number | null
  /** Median duration in ms across counted trials; null when nothing counted. */
  durationMs: number | null
  /** Median duration in ms across passing trials; null when no trial passed. */
  passingDurationMs: number | null
  /** Mean total USD cost (agent + judge) across counted trials with known cost; null when unknown. */
  costUsd: number | null
  /** Total cell USD cost divided by passing trials; null when no trial passed or cost is unknown. */
  costPerSuccess: number | null
}

/** One agent and environment of an evaluation, and how its trials went. */
export type CellRecord = Cell & {
  /** `sha256` of `fingerprintParts`; results are comparable only when it matches. */
  fingerprint: string
  fingerprintParts: FingerprintParts
  /**
   * The environment's digest; null for none. With `environment`, the key into
   * `RunRecord.environments`: environments with the same contents share a digest.
   */
  environmentDigest: string | null
  /** Structured agent identity for this cell (`id`, `harness`, `model`). */
  agent: CellAgent
  /**
   * The gateway in the config's `gateway` list its agent resolved to (`direct` is each
   * provider's own key); unset when no config or pin named one.
   */
  gateway?: string
  /**
   * The reasoning effort reeval asked the agent for: the factory's, or `medium` where it set
   * none and the harness and model take one; null when reeval asked for none, leaving the CLI's
   * own default. Fast is not this.
   */
  effort: string | null
  /** Oracle metadata when this cell ran a `defineOracle` reference solution or canary. */
  oracle?: OracleCellMeta
  /** Environment keys the variant replaced on the baseline's (or a child on its parent's). */
  overrides: string[]
  /**
   * Set by `trials: { bestOf }`: the cell stopped once a majority of this many trials agreed, and
   * gates on that majority. `trials` still counts every planned trial, the skipped ones included.
   */
  bestOf?: number
  /** The cell's trials' agent and judge costs added up; unset where none has one. */
  cost?: { agent?: CostTotal; judge?: CostTotal }
  trials: number
  pass: number
  fail: number
  infraError: number
  skipped: number
  /** pass@1: pass / (pass + fail); infra errors and skips excluded. */
  passRate: number | null
  /** Per-cell pass, pass@k, pass^k, and passing/all-trial effort & cost metrics. */
  metrics: CellMetrics
  /** Filled from `pass` and `fail`. */
  scores?: ScoreSummary
  /**
   * Outcome of this cell under the evaluation's resolved gates (or its trial summary when ungated).
   */
  outcome: Outcome
  /** Unset on an eval with several `cases`, whose variants have `EvalEntry.lifts`. */
  lift?: Lift
  /**
   * On an eval with several `cases`: the cell's mean score over them.
   */
  rate?: CellRate
  /**
   * Each assertion/grader, by label, seen in any trial of the evaluation, over this cell's counted
   * trials; on a variant cell, the baseline's beside it. Unset when no trial recorded any.
   */
  checks?: CellCheck[]
  /**
   * Distinct first-turn prompts this cell's trials sent (`sha256` of the prompt text). Optional
   * on older records; readers compare `turns[0].prompt` when absent.
   */
  prompts?: Array<{ sha256: string; at?: string }>
}

/** How often one grader passed: a counted trial that never reached it counts it `notRun`. */
export type CheckTally = {
  pass: number
  fail: number
  error: number
  notRun: number
  /** Trials that recorded `not_applicable` for this grader; never in the pass/fail denominator. */
  notApplicable: number
}

/**
 * One grader over a cell's counted trials. `verdict` (variant cells) is `discriminates` when
 * every answered instance passes on one side and fails on the other, `both-pass` when every
 * answered instance passes on both sides, `both-fail` when every answered instance fails on both
 * sides, or `mixed` otherwise. It is absent when either side has no pass or fail.
 */
export type CellCheck = CheckTally & {
  label: string
  baseline?: CheckTally
  verdict?: GraderVerdict
}

export type GraderVerdict = 'discriminates' | 'both-pass' | 'both-fail' | 'mixed'

/** Counts trials, except `evals`. */
export type RunSummary = {
  evals: number
  trials: number
  pass: number
  /** Every failed trial, including `notGated` ones. */
  fail: number
  /** Failed trials in ungated cells (baselines, by default), which don't fail the run. */
  notGated: number
  infraError: number
  skipped: number
  /** Pass plus fail over gated cells: the pass-rate denominator. Optional on older records. */
  counted?: number
  /** Gated-cell pass/fail split; optional on older records. */
  gated?: { pass: number; fail: number }
  /** Ungated-cell pass/fail split; optional on older records. */
  ungated?: { pass: number; fail: number }
  /** Trials an unhandled turn error moved out of pass or fail; optional on older records. */
  reclassified?: number
}

/** The tokens the run used, as the harnesses count them, and what they cost. */
export type Cost = {
  /** Prompt tokens, cache reads and writes included. */
  inputTokens: number | null
  outputTokens: number | null
  /** The same totals split as each turn reports them. */
  usage: TokenUsage | null
  source: 'reported' | 'unreported'
  /** The trials' costs added up; unset when none has one. */
  agentUsd?: CostTotal
  /** The judge calls' costs added up; unset when none has one. */
  judgeUsd?: CostTotal
}

/**
 * The `reeval run` settings that shaped a run's plan, as it was first started. A resume keeps
 * them, so it finishes the trials the run planned.
 */
export type RunInvocation = {
  /** `--trials`; unset when each cell ran its own `trials`. */
  trials?: number
  /** The suite the run was selected with; unset when it had none. */
  suite?: string
  /** `--concurrency` or `REEVAL_CONCURRENCY`; unset when the config or the machine sized it. */
  concurrency?: number
  /** The filter arguments. */
  filters: string[]
  /** `--tag`, without the suite's own tags. */
  tags: string[]
  /** `--trait`, as given (`key=value`); unset without any. */
  traits?: string[]
  /** `--cell`; unset without any. */
  cells?: string[]
  /**
   * The file `--events` wrote the run's event stream to, from the project root in posix form
   * (`../…` outside it), so a resume appends to it; unset without `--events`.
   */
  events?: string
  /** Oracle mode (`--oracle` or suite `oracle`): `true` for all oracles, or the named ones. */
  oracle?: true | string[]
}

export type RunRecord = {
  kind: 'reeval-run'
  schemaVersion: typeof SCHEMA_VERSION
  /** Also the file name: `<UTC start>_<short sha>_<author or ci>`. */
  runId: string
  /** True when the run executed oracles instead of agents (`reeval run --oracle`). */
  oracle?: true
  /** `budget` when `budget.duration` stopped new trials from starting. */
  status: 'complete' | 'interrupted' | 'budget'
  startedAt: string
  endedAt: string
  /** How long the run ran, counting each `--retry-errors` of it but not the time between them. */
  durationMs: number
  /**
   * When each `reeval run --retry-errors` of the run started, oldest first; unset for a run never
   * retried. A `--resume` of the run while it's `interrupted` finishes the last one.
   */
  retriedAt?: string[]
  author: string
  git: GitInfo | null
  /**
   * The run's trace, `spans.jsonl`: what ran where and when, one OpenTelemetry-shaped span per line
   * (`RunSpan`): the run, its image builds, each machine and container, and each trial with its
   * lease and phases. Absent in records from before reeval wrote one.
   */
  spans?: FileRef
  runner: RunnerInfo
  dependencies: {
    /** Lockfiles in the project root (and the repo root, if different), by content hash. */
    lockfiles: Array<{ path: string; sha256: string }>
  }
  stack: Stack
  /** Each environment the run applied, fingerprinted; secret values are never included. */
  environments: EnvironmentRecord[]
  /** The suite name this run executed under, or null when no suite was active. */
  suite?: string | null
  /** How `reeval run` was started; `--resume` plans with it again. Unset in older records. */
  invocation?: RunInvocation
  /**
   * What the run planned before it started, and each level whose sandbox ran as root, with
   * capabilities added back or with host devices.
   */
  plan: {
    evals: number
    cells: number
    trials: number
    estimateMs: number
    sandboxWarnings: SandboxWarning[]
  }
  budget: { trials?: number; duration?: string | number } | null
  /**
   * The run's settings. `sandbox` is the id of each sandbox the planned trials ran on, after the
   * profile's defaults, joined with `, `.
   */
  config: {
    sandbox: string
    environment: string | null
    /**
     * The config's `trials` (with `bestOf`, the most a cell runs); 1 when it sets none, though a
     * compare's cells then run 4 each.
     */
    trials: number
    /** Set by the config's `trials: { bestOf }`. */
    bestOf?: number
    judgeModel: string | null
    threshold: number
    timeoutMs: number
    /** Trials that ran at once; not part of `configHash`, since it doesn't change results. */
    concurrency: number
    configHash: string
  }
  cost: Cost
  /** Which artifacts sit next to this record. Refs to files that weren't kept are removed. */
  artifacts: ArtifactLevel
  /**
   * The trials' debug data uploaded with the run to its store (`history.debug`), each file by
   * its path in `.reeval/debug/<run>/` (`<eval>/<cell>/<n>/requests.ndjson`); absent when none was.
   */
  debug?: RunDebug
  redaction: { version: 1 }
  summary: RunSummary
  evals: EvalEntry[]
  /**
   * Every trial's `secretWarnings`, each with the trial's `key` as `trialId`; absent when
   * there's none.
   */
  secretWarnings?: Array<SecretWarning & { trialId: string }>
  /**
   * In records from before an eval with `cases` was one entry, each eval with `cases` that ran.
   * Never written now; reading such a record folds it into its eval.
   */
  families?: FamilyRecord[]
  /**
   * These are redacted errors outside any trial: an evaluation file that didn't load, a rejection
   * or throw no trial awaited, or a worker that died. Any one fails the run. Unset when there
   * were none.
   */
  errors?: string[]
  /**
   * Each `reeval regrade` of the run, oldest first, which its trials read as; unset when it has
   * none, or when it's read with `--original`. Readers set it from the run's `regrades/` folder.
   */
  regrades?: RegradeNote[]
}

/** A regrade a record was read with. */
export type RegradeNote = {
  id: string
  at: string
  /** The keys of the trials it changed. */
  trials: string[]
}

/**
 * What one `reeval regrade` changed in one run: the trials whose grades it changed, each with
 * its new grades, score and outcome, which readers put in place of the recorded ones. The record
 * itself is never rewritten.
 */
export type RegradeRecord = {
  kind: 'reeval-regrade'
  schemaVersion: 3
  /** Also the file name in the run's `regrades/` folder: `<UTC time>_<random>`. */
  id: string
  /** The id of the run it regrades. */
  regradeOf: string
  at: string
  /** The reeval version that wrote it. */
  reeval: string
  /** The commit the graders were read at; null outside a git repository. */
  git: { sha: string; dirty: boolean } | null
  /** `--grader`: the only graders it ran; unset when it ran every grader that changed. */
  graders?: string[]
  trials: RegradedTrial[]
  /** Re-run eval-level question answers by eval id, written when `reeval regrade --questions` ran. */
  evalAnswers?: Record<string, QuestionAnswer[]>
}

/** One trial as a regrade left it. */
export type RegradedTrial = {
  /** The trial's `key` in the run record. */
  key: string
  /**
   * Every grade it reads with now, in the eval's order, a grade not regraded as it was. A reader
   * takes from it only the grades its `actions` rescored, recomputed or added, over what earlier
   * regrades left, so two regrades of different graders both hold.
   */
  grades: GradeRecord[]
  score: number
  outcome: 'pass' | 'fail'
  /** Why it fails now: its score under the run's target; null when it passes. */
  error: TrialError | null
  /** What happened to each grader on it. */
  actions: RegradeAction[]
}

/**
 * What a regrade did with one grader on one trial: `kept` it (unchanged, or not selected),
 * `rescored` its stored grade (its score, weight or required changed), `recomputed` it (its
 * fingerprint changed: `changed` names the parts), ran a `new` grader, left one the eval no
 * longer has (`not-found`), kept one whose inputs the run didn't keep (`inputs-missing`, with
 * `reason`) or kept one whose grade couldn't be had (`failed`: a judge that errored, a grader
 * sandbox that didn't start, a timeout or an interrupt, with the error as `reason`). A code
 * grader's own throw is `recomputed`, its grade holding the error and scoring 0 as a run's does.
 */
export type RegradeAction = {
  grader: string
  action: 'kept' | 'rescored' | 'recomputed' | 'new' | 'not-found' | 'inputs-missing' | 'failed'
  changed?: string[]
  reason?: string
}

/** These fields describe what ran and graded the agents: the machine, images, harnesses, and judge. */
export type Stack = {
  /** The reeval version that wrote the run. */
  reeval: string
  /** `process.versions.node`, or the compatible Node version reported by another runtime. */
  node: string
  /** The runtime reeval ran on, `node`, `bun`, `deno`, or another, and its version. */
  runtime?: { name: string; version: string }
  /**
   * The evaluation language, `typescript` for `*.eval.ts` files, and the version of its toolchain
   * when the runner reports one.
   */
  language?: { name: string; version?: string }
  os: string
  arch: string
  /** Every image a trial started from. `id` is content-addressed; `repoDigests` exist only after the image is pushed. */
  images: Array<TrialImage & { repoDigests: string[] }>
  /** Exact versions of the packages that run and grade the agent. */
  packages: Record<string, string>
  /**
   * For each harness, the record includes its configured `model` and the `effort` it ran at,
   * `resolvedModels` (what it reported serving, with the variant it resolved), and
   * `resolvedEffort` (reasoning-effort suffixes those labels named). Fast (`[fast=true]`) is not
   * `resolvedEffort`.
   */
  harnesses: Array<{
    id: string
    kind: string
    /** The configured model, when the harness has one. */
    model: string | null
    /**
     * The reasoning effort reeval asked the harness for: the factory's, or `medium` where it set
     * none and the harness and model take one; null when reeval asked for none, leaving the
     * CLI's own default. Fast is not this.
     */
    effort: string | null
    /**
     * The models the harness reported serving, across every turn in the run, with the variant it
     * resolved (`composer-2.5[fast=false]` for `composer-2.5` with no `params`); empty when it
     * reports none.
     */
    resolvedModels: string[]
    /**
     * Reasoning-effort suffixes those served models named (`medium` from
     * `gpt-5.6-luna[effort=medium]`); empty when they name none. Fast is not this.
     */
    resolvedEffort: string[]
  }>
  /**
   * The run's judge: the config's, with what the profile's `judge` and `defaults.judge` set over it.
   * `config.judgeModel` and `config.threshold` name the same one.
   */
  judge: {
    /** Its model; groups, evals and calls may use others (see each verdict). */
    model: string | null
    /** Model ids the provider reported serving, across every judge call in the run. */
    resolvedModels: string[]
    threshold: number
    /** Changes when reeval, the AI SDK or the provider adapter (and so the judge prompt) change. */
    version: string
    /** The config's default judge inputs, every key resolved. Unset when the config names none: each judge grader names its own. */
    state?: ResolvedJudgeStateOptions
  }
  /** Union of every trial's context files. */
  context: ContextFile[]
  /** What evaluation fingerprints hash; fingerprints from different scopes aren't comparable. */
  fingerprintScope: string[]
}

/** The parts of a run's stack that `reeval compare` checks for drift. */
export type StackSummary = {
  imageIds: string[]
  agentClis: string[]
  harnesses: string[]
  /** `name@digest` per environment. */
  environments: string[]
  judgeModel: string | null
  /** What the judge provider reported serving; differs from `judgeModel` on silent updates. */
  judgeServed: string[]
  judgeVersion: string
  threshold: number
  fingerprintScope: string[]
}

/** A cell in a `HistoryEntry`: enough to follow cells, variants and lift across runs. */
export type HistoryCell = Pick<
  CellRecord,
  | 'key'
  | 'role'
  | 'variant'
  | 'harness'
  | 'agent'
  | 'environment'
  | 'environmentDigest'
  | 'fingerprint'
  | 'fingerprintParts'
  | 'trials'
  | 'pass'
  | 'fail'
  | 'infraError'
  | 'skipped'
  | 'passRate'
  | 'metrics'
  | 'scores'
  | 'outcome'
  | 'bestOf'
  | 'oracle'
> & {
  lift?: { vs: string; points: number; lo: number; hi: number; withinNoise: boolean }
  /** Median tool calls, agent time and tokens over the counted trials; null when none counted. */
  effort: CellEffort | null
  /** Of `fail`, the trials the run's interrupt canceled (`error.kind: 'aborted'`); unset when none. */
  canceled?: number
}

/** One case of an eval with `cases` in a `HistoryEntry`. */
export type HistoryCase = Pick<
  CaseRecord,
  'key' | 'outcome' | 'verdict' | 'fingerprint' | 'hash'
> & {
  cells: HistoryCell[]
}

/** A pooled lift as the history listing keeps it: enough to compare its gate. */
export type FamilyLiftSummary = Pick<FamilyLift, 'variant' | 'vs' | 'points' | 'outcome'> & {
  lo: number
  hi: number
  /** Unset when the compare has no `minLift`, so the lift can't fail. */
  minLift?: number
}

/**
 * Which runs a run is like-with-like with, derived from its record (`runScope` in `reeval/view`):
 * runs with the same `configKey` ran the same suite, `reeval run` arguments and settings.
 */
export type RunScope = {
  /** The suite's name; null without one. */
  suite: string | null
  /**
   * The run was narrowed: `invocation` has filters, `--tag`, `--trait` or `--trials`. An eval left
   * out by `.only` doesn't set it, since the record's `skip` doesn't tell `.only` from `.skip`.
   */
  subset: boolean
  /**
   * The hex `sha256` of the suite name, the invocation's `trials`, `filters`, `tags` and `traits`,
   * the config's `environment`, `trials`, `bestOf`, `judgeModel`, `threshold` and `timeoutMs`, and
   * `stack.fingerprintScope`, as canonical JSON with a version, `v: 2`, which any change to these
   * inputs or their canonicalization bumps, so a newer reeval's keys never silently match an older
   * one's.
   */
  configKey: string
}

/**
 * One line of the derived history listing: cached locally by the CLI, and the run header in the
 * studio's index shards.
 */
export type HistoryEntry = {
  runId: string
  recorded: boolean
  /** True when this run executed oracles instead of agents. */
  oracle?: true
  status: RunRecord['status']
  /** Unset on entries built before it; `runScope` derives it from any record. */
  scope?: RunScope
  startedAt: string
  durationMs: number
  author: string
  git: Pick<GitInfo, 'sha' | 'branch' | 'dirty'> | null
  runner: RunnerInfo['kind']
  /** The CI provider, its run page and pull request, for CI runs. */
  ci: {
    provider: string
    runUrl: string | null
    pr: { number: number | null; baseRef: string | null } | null
  } | null
  harnesses: string[]
  summary: RunSummary
  /** The run's tokens, summed from the turns that reported them. */
  usage: TokenUsage | null
  stack: StackSummary
  evals: Array<{
    id: string
    key: string
    slug: string
    fingerprint: string
    sources: EvalEntry['sources']
    source?: EvalEntry['source']
    revision?: EvalEntry['revision']
    outcome: Outcome
    passRate: number | null
    minScore: number
    gated: boolean
    gates: GateResult[]
    scores?: ScoreSummary
    cells: HistoryCell[]
    /** An eval with `cases`: each case that ran, with its own cells; unset without cases. */
    cases?: HistoryCase[]
    /** With `cases`: how many the list has. */
    caseCount?: number
    /** With `cases` and `compare`: each variant's lift paired by case. */
    lifts?: FamilyLiftSummary[]
    /** With `cases`: its cells' rates over the cases that a `{ passRate }` gate gates; unset when none. */
    rates?: Array<
      Pick<FamilyRate, 'cell' | 'rate'> & Required<Pick<FamilyRate, 'passRate' | 'outcome'>>
    >
    /**
     * Each grader its trials were graded with, by name: a digest of its fingerprint, score
     * function, weight and required. Unset when no trial was graded.
     */
    graders?: Record<string, string>
    /** A regrade changed one of its trials' grades. */
    regraded?: true
  }>
  /** The run's errors outside any trial; unset when there were none. */
  errors?: string[]
}

/**
 * A subagent a trial's agent spawned (`subagents[]`). `toolCalls` and `fileEdits` count its
 * events in the trajectory; null when its harness doesn't report them (`events: 'none'`).
 * `prompt` and `finalMessage` are cut at 8 KB.
 */
export type SubagentRecord = {
  /** The spawn call's `toolCallId`, which the subagent's trajectory events carry as `subagent`. */
  id: string
  /** 1, 2, … in spawn order across the trial. */
  n: number
  /** The index of the turn that spawned it. */
  turn: number
  /** The `id` of the subagent that spawned it; absent for the agent's own. */
  parent?: string
  /** The harness's own id for it: Claude Code's agent id, Codex's thread id, Cursor's agent id. */
  nativeId?: string
  /** The kind of agent it ran as, such as Claude Code's `subagent_type`. */
  agent?: string
  /** The model that served it. */
  model?: string
  prompt: string
  /** How it ended; null when unknown, or it was still running when its turn ended. */
  status: 'completed' | 'failed' | 'canceled' | null
  /** How long it ran; null when unknown. */
  durationMs: number | null
  /** True when it ran in the background, its spawn call returning as it started. */
  background?: true
  /** Whether the harness streams its events (`streamed`) or not (`none`). */
  events: 'streamed' | 'none'
  toolCalls: number | null
  fileEdits: number | null
  /** Its own model calls' tokens, its own subagents' left out; null when they can't be read. */
  usage: TokenUsage | null
  /** Its last message, as its spawn call's result or its harness's notice gave it. */
  finalMessage?: string
}
