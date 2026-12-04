import type {
  CostUsd,
  EventTime,
  ModelCallEvent,
  PluginPart,
  ProviderStopRecord,
  SubagentRun,
  SubagentUsage,
  TokenUsage,
  TrajectoryEvent,
  TurnStatus,
  VertexPublisher,
  WebEventType,
} from '@reeval/agents'
import type { HarnessOptions, ToolName } from '@reeval/agents/options'
import type {
  Experimental_DecisionModel,
  Experimental_DecisionQuestion,
  Experimental_DecisionResult,
  Experimental_DecisionState,
  Experimental_DecisionStatePart,
} from 'ai'
import type { Grader, GraderList } from './grade/types.ts'

export type { OracleCellMeta, OracleCheckRecord } from './oracle/types.ts'

import type {
  ArtifactLevel,
  ExportFormat,
  FileRef,
  JudgeRetry,
  RecordMode,
  SecretWarning,
} from './history/types.ts'
import type { Oracle, OracleCellMeta, OracleCheckRecord } from './oracle/types.ts'
import type { EvalQuerySource, EvalQuestionContext, QuestionCitation } from './questions/types.ts'

export type {
  CostUsd,
  EventTime,
  ModelCallEvent,
  PluginPart,
  ProviderStopRecord,
  SubagentRun,
  SubagentUsage,
  TokenUsage,
  TrajectoryEvent,
  TurnStatus,
  VertexPublisher,
  WebEventType,
} from '@reeval/agents'
export type { HarnessOptions, SharedOption, ToolName } from '@reeval/agents/options'
export type {
  EvalQuerySource,
  EvalQuestionContext,
  FreeformQuestionAnswer,
  PairOrderJudgment,
  PairwisePairResult,
  PairwiseQuestionAnswer,
  PairwiseSummaryRow,
  QuestionAnswer,
  QuestionCitation,
  QuestionTokenUsage,
  QuestionTrace,
} from './questions/types.ts'

/** More than zero and at most 596h: `90s`, `15m`, `1h`, or a number of milliseconds. */
export type Duration = number | `${number}${'ms' | 's' | 'm' | 'h'}`

export type ExecResult = { exitCode: number; stdout: string; stderr: string }

/** How `c.exec` reruns a command that exits non-zero, for a check that can fail on a transient. */
export type ExecRetry = {
  /** Extra tries after a non-zero exit, a whole number from 0. Default 0. */
  retries?: number
  /** Milliseconds to wait before each extra try. Default 1000. */
  interval?: number
}

/** `c.exec`'s options for a command it waits for. */
export type ExecOptions = ExecRetry & {
  env?: ExecEnv
  /** A name kept with the command's result in the record, for a grader to find it by. */
  label?: string
}

/**
 * Variables `c.exec` sets for one command, over the environment's own. A value whose name looks
 * like a secret's (`KEY`, `TOKEN`, `SECRET`, `PASSWORD`, `CREDENTIAL`) is masked in everything
 * reeval writes, as a host variable's is. The host value of a secret the environment brokers
 * goes in as its placeholder, which the gateway swaps back on that secret's hosts.
 */
export type ExecEnv = Record<string, string>

/** One run of a `c.exec` command that had `retries`. */
export type ExecTry = { exitCode: number; durationMs: number }

/** Live tab size for `c.capture()`. Default 1280×720 when the call and cascade omit `viewport`. */
export type CaptureWindow = {
  /** In CSS pixels. */
  width: number
  /** In CSS pixels. */
  height: number
}

/**
 * Author camera. `{ width, height }` is the live window and the saved PNG.
 * `'full-page'` keeps the default window and saves with `captureBeyondViewport`.
 */
export type Viewport = CaptureWindow | 'full-page'

/**
 * Chromium look-ready events. `'load'` is `window` load (`Page.loadEventFired`).
 * `'idle'` is `Page.lifecycleEvent` `networkAlmostIdle`.
 */
export type CaptureWait = 'load' | 'idle'

/** Same shape at top-level `wait` and `{ wait }` between instructions. */
export type Wait = CaptureWait | { ms: number }

export type CaptureInstruction = string | { wait: Wait }

/** The keys a capture's driver presses. In a focused `<select>`, the arrows change the choice. */
export type CaptureKey =
  | 'Tab'
  | 'Enter'
  | 'Escape'
  | 'Backspace'
  | 'Space'
  | 'ArrowUp'
  | 'ArrowDown'
  | 'ArrowLeft'
  | 'ArrowRight'

/** A move on the page. */
export type CaptureUseMove = (
  | { type: 'click'; x: number; y: number }
  /** `replace` selects what the focused field holds first, so the text replaces it. */
  | { type: 'type'; text: string; replace?: boolean }
  | { type: 'key'; key: CaptureKey }
  | { type: 'scroll'; x: number; y: number; dy: number }
  | { type: 'drag'; x: number; y: number; toX: number; toY: number }
  | { type: 'hover'; x: number; y: number }
) & {
  /**
   * The move finishes its instruction: once the page settles, the journey goes on to the next.
   * A model's final move that changed nothing on the page is asked about again instead.
   */
  final?: boolean
}

/** A move, or `done`: the instruction's goal is met without another move. */
export type CaptureUseAction = CaptureUseMove | { type: 'done' }

/** One list per instruction string. Tests; never downloads a model. */
export type CaptureUseScript = CaptureUseAction[][]

/** Resolved vision driver after cascade, call override and analysis fallback. */
export type CaptureUse = { model: string } | { fake: CaptureUseScript }

/**
 * Camera defaults for `c.capture()`. Cascades config → profile defaults → group → eval,
 * shallow-merged. `viewport` on a level replaces the whole value. `port` is not an option:
 * pass it as the first argument to `c.capture`.
 */
export type CaptureOptions = {
  /** The window and saved PNG size, or `'full-page'`. Default 1280×720. */
  viewport?: Viewport
  /** How long to poll before failing; a 502, 503 or 504 is polled past until then. Default `'60s'`. */
  timeout?: Duration
  /** `false` refuses the host `chrome-headless-shell` binary. `c.capture()` then throws. */
  browser?: boolean
  /**
   * Vision model for `instructions`. Cascades like `question`. Default is `analysis.model`, else
   * the trial's judge model, whichever is first a language model; never Jev.
   */
  model?: string
}

/** A background process started by `c.exec(..., { background: true })` or `c.serve`. */
export type BackgroundHandle = {
  kill(): Promise<void>
}

/** `c.serve`: a background process plus the port it listens on. */
export type ServeHandle = BackgroundHandle & { port: number }

/** How reeval decides a service is ready; with neither field, a TCP connect to its `port`. */
export type ServiceReady = {
  /** An HTTP GET path that must answer 2xx. */
  path?: string
  /** A command run in the service, retried until it exits 0. */
  command?: string
  /** How long to wait before the trial fails as infrastructure; default 60s. */
  timeout?: Duration
}

/** What `defineService` takes: the service's image and how it starts. */
export type ServiceSpec = (
  | {
      /** An image reference, such as `postgres:16`. */
      image: string
      dockerfile?: never
      context?: never
    }
  | {
      image?: never
      /** A Dockerfile path, relative to the file it's written in. */
      dockerfile: string
      /** The build context; default the Dockerfile's directory. */
      context?: string
    }
) & {
  /** Files copied into the service before it starts, by path in the service. */
  files?: Record<string, string | HostFile>
  /** Variables the service gets; secrets get their real values. */
  env?: Record<string, string | Secret>
  /** The command it runs; default the image's own entrypoint. */
  command?: string
  /** The port it listens on. */
  port: number
  /** How reeval decides it's ready. */
  ready?: ServiceReady
  /** Commands run in the service, in order, once it's ready. */
  setup?: string[]
}

/** A service an eval declares in `services` and starts with `c.service`. Made by `defineService`. */
export type Service = ServiceSpec & {
  kind: 'service'
  /** Its name, unique among the eval's services. */
  name: string
  /** Its sandbox address, for an environment's `env`. */
  url: ServiceUrl
}

/** A started, ready service, from `c.service`. */
export type ServiceHandle = {
  /** The service's name. */
  name: string
  /** Its address from the sandbox: `http://<name>.reeval.internal:<port>`. */
  url: string
  /** Its address from the runner, for task code. */
  hostUrl: string
  /** Its hostname from the sandbox. */
  host: string
  /** Its port from the sandbox. */
  port: number
  /** Stops the service early; it also stops when the trial ends. */
  stop(): Promise<void>
}

/**
 * What `c.capture()` returns: the PNG is also in the trial record under `artifacts/`, and the
 * page facts in `artifacts/<name>.capture.json` beside it.
 */
export type Capture = CapturePage & {
  name: string
  /** Container port that was tunneled. */
  port: number
  /** Path on the app, as passed in. */
  path: string
  /** What the author asked, including `'full-page'`. */
  viewport: Viewport
  /** `artifacts/<name>.png` under the trial directory. */
  file: { path: string; sha256: string; bytes: number }
}

/** One message the page's console showed while it was captured. */
export type CaptureConsoleMessage = {
  level: 'error' | 'warning' | 'info' | 'log' | 'debug'
  /** The message, at most 2000 characters, with the app's own URLs as paths. */
  text: string
  /**
   * `console-api` for the page's `console.*` calls; otherwise the browser's own source, such as
   * `network` (a request that failed), `javascript`, `security` or `deprecation`.
   */
  source: string
  /** The script or resource it came from, as a path when it's on the app. */
  url?: string
}

/** A request the page made that failed or answered 400 or above. */
export type CaptureFailedRequest = {
  method: string
  /** As a path when it's on the app. */
  url: string
  /** The response's status; absent when no response came. */
  status?: number
  /** The browser's error, such as `net::ERR_CONNECTION_REFUSED`; absent when a response came. */
  error?: string
}

/** A class of HTTP status for `toHaveStatus()`: `'2xx'` is 200 to 299. */
export type StatusRange = `${1 | 2 | 3 | 4 | 5}xx`

/**
 * What the browser saw while it loaded and captured a page: `<name>.capture.json` beside the
 * capture's PNG, and these fields of the `Capture` that `c.capture()` returns. On the fake
 * sandbox, which has no browser, `status` and `finalUrl` come from an HTTP GET and the lists are
 * empty.
 */
export type CapturePage = {
  /**
   * The HTTP status of the main frame's latest document, after redirects. A full navigation
   * replaces it; a client-side route change keeps it. Absent when no response came.
   */
  status?: number
  /** Where the page ended up, after redirects and client-side routing: a path on the app. */
  finalUrl: string
  /** Each message the console showed, in order; at most 100 of each level. */
  console: CaptureConsoleMessage[]
  /**
   * The page errors: each uncaught exception and unhandled promise rejection, with its stack, at
   * most 100.
   */
  errors: string[]
  /** Requests that failed or answered 400 or above, in order, at most 100. */
  failedRequests: CaptureFailedRequest[]
  /** How many messages, errors and requests the caps left out; absent when none. */
  dropped?: number
}

/** A capture's `artifacts/<name>.capture.json`: its page facts, versioned. */
export type CapturePageFile = {
  schemaVersion: 1
} & CapturePage

/**
 * Optional camera and path for `c.capture(port | ServeHandle, options?)`.
 * `port` is the first argument, not a field here. Default `path` is `/`;
 * default `name` is derived from the path. `wait` and `instructions` are call-only.
 */
export type CaptureCall = {
  /** The `artifacts/<name>.png` file name: 1 to 100 of `a-z`, `0-9`, `_` and `-`, starting with a letter or digit. Unique within the trial. */
  name?: string
  path?: string
  viewport?: Viewport
  timeout?: Duration
  /** Look-ready once, before the first model shot or the saved PNG. Default `'load'`. */
  wait?: Wait
  /** Journey: goal strings and `{ wait }` beats. Tests may pass `fakeInstructions(...)`. */
  instructions?: CaptureInstruction[]
  /** Overrides cascaded `capture.model` for this call. */
  model?: string
}

export type FileChange = { path: string; status: 'added' | 'modified' | 'deleted' }
export type Diff = { patch: string; files: FileChange[] }

/**
 * Where a turn's time went, in ms, summing to its `durationMs`. Each moment counts once, as the
 * first of: `waitingMs`, a background job the agent waited on (from the call that started it
 * through the polls that checked on it), `toolMs`, a tool call, `modelMs`, a model call, and
 * `otherMs`, the rest (the harness's own work, and time between calls). `modelMs` is null when
 * the turn's model calls weren't seen one by one: on a sandbox without the egress gateway, and
 * on Cursor, whose turn is one stream; that time is in `otherMs`. Which calls wait is a heuristic
 * over the trajectory: a shell call run in the background (`run_in_background`, a trailing `&`,
 * `nohup`, or the command a Cursor terminal file names), then `sleep` and `wait` commands, output
 * tools (`BashOutput`, `TaskOutput`) and reads of a Cursor terminal file.
 */
export type TimeSplit = {
  modelMs: number | null
  toolMs: number
  waitingMs: number
  otherMs: number
}

/**
 * Costs added up: `basis` is `reported` only when every part was. `unpriced` counts the parts
 * (trials, or judge calls) that used tokens but have no cost, which `usd` leaves out.
 */
export type CostTotal = CostUsd & { unpriced?: number }

/** One agent turn. Immutable once `c.send()` resolves. */
/** A turn as data, as a record or another language's runner carries it: `Turn` without its methods. */
export type TurnData = {
  prompt: string
  /** The agent's final message for this turn. */
  text: string
  status: TurnStatus
  startedAt: string
  durationMs: number
  trajectory: TrajectoryEvent[]
  /** Tokens the turn used, its subagents' included; null when the harness reports none. */
  usage: TokenUsage | null
  /**
   * The model the harness says served the turn, e.g. `composer-2.5[fast=false]`; null when it
   * reports none. It can differ from the requested one (an alias, or parameters it filled in).
   */
  model: string | null
  /**
   * Event types the harness couldn't report for this turn: the agent may have searched or
   * fetched with no event in `trajectory`. `toHaveSearched()` and `toHaveFetched()` refuse
   * such a turn. Usually `[]`; a Cursor turn
   * whose web calls the adapter couldn't recover (its SDK drops them from the stream) is
   * `['web-search', 'web-fetch']`.
   */
  unreported: WebEventType[]
  /** Workspace changes since the eval started, as of the end of this turn. */
  diff: Diff
}

export type Turn = TurnData & {
  /** Runs in the eval's sandbox. Same as `c.exec`. */
  exec(command: string, options?: ExecOptions): Promise<ExecResult>
  readFile(path: string): Promise<string | null>
}

/** Any JSON value. */
export type JSONValue =
  | null
  | boolean
  | number
  | string
  | JSONValue[]
  | { [key: string]: JSONValue }

/** JSON fields the judge sees for the turn: task, output, files, diff, optional contents. */
export type JudgeJsonState = { [key: string]: JSONValue }

/** A capture sent to `experimental_decide` as a file part. */
export type JudgeFilePart = {
  type: 'file'
  mediaType: string
  data: Uint8Array
}

/**
 * What `experimental_decide` (and a fake judge) receive: a JSON object when the call has no
 * captures, or an ordered list of one JSON part plus each capture's file part.
 */
export type JudgeState =
  | JudgeJsonState
  | Array<{ type: 'json'; value: JudgeJsonState } | JudgeFilePart>

/** A capture this judge call sent as a file part. Bytes live in the `artifacts/<name>.png` file. */
export type JudgeArtifactRef = {
  name: string
  /** The `artifacts/<name>.png` path under the trial directory. */
  path: string
  sha256: string
  bytes: number
  mediaType: 'image/png'
}

/**
 * A canned judge for tests and dry runs; see `fakeJudge()` in `reeval/judge`. `score` as a
 * function of the state the judge would see works per group, eval or call, not in the config.
 */
export type FakeJudgeModel = {
  kind: 'fake-judge'
  /** The score (0–1) every call gets, or a function of the state it would see. */
  score: number | ((state: JudgeState) => number)
  /** A judge grader's answer when it has `answers`, or a function of the state it would see. */
  answer?: string | ((state: JudgeState) => string)
}

/**
 * `'provider/model'` (e.g. `'typesafe-ai/jev-1.14.0'`, `'google/gemini-3.8-flash'`), an AI SDK
 * decision model object (per group, eval or call only), or a fake judge.
 */
export type JudgeModel = string | FakeJudgeModel | { readonly specificationVersion: string }

/** Merged field by field down the cascade, so per-model settings can join as new fields. */
export type JudgeOptions = {
  /** The model that grades. */
  model?: JudgeModel
  /** AI SDK provider options for the judge's calls, keyed by provider. */
  providerOptions?: Record<string, Record<string, JSONValue>>
  /** The most judge calls to this model's provider at once, across the run. */
  maxConcurrent?: number
  /**
   * The gateway the judge's calls go through, by name or by its helper. It skips the config's
   * `gateway` fallback: the plan refuses a gateway that isn't listed or can't serve the model.
   */
  gateway?: GatewayName | GatewayDescriptor
}

/**
 * What a judge is shown beside the question. Every input is off unless it's turned on, and a
 * judge turns on at least one; each is a key of the judge's state, or the captures sent as file
 * parts.
 */
export type JudgeInputs = {
  /** The graded turn's prompt. */
  task?: boolean
  /** The graded turn's final message. */
  output?: boolean
  /** `status path` lines for the changed files, under `diff`'s patterns. */
  files?: boolean
  /**
   * The diff since the eval started. A list is gitignore-style patterns over workspace paths:
   * the last matching pattern wins and `!` excludes.
   */
  diff?: boolean | string[]
  /**
   * Workspace files shown whole, as they are now, changed or not: exact paths or gitignore-style
   * patterns (`'**'`, `'src/**'`; the last match wins, `!` excludes) over the files git sees in
   * the workspace. A missing exact path is `null`; a pattern that matches nothing adds nothing.
   * These files leave the diff.
   */
  contents?: string[]
  /**
   * The graded turn's trajectory as text lines: `true` is messages and tool calls with tool
   * output clipped, `'tools'` tool calls only, `'full'` adds reasoning and whole tool output.
   * Each subagent's events show under its spawn call; `{ detail, agent, subagents }` picks the
   * detail and whose events (`TrajectoryView`).
   */
  trajectory?: JudgeTrajectory
  /** `c.exec` results so far; a list shows only those commands, as passed to `c.exec`. */
  checks?: boolean | string[]
  /** `c.observe()` values so far, by name; a list shows only those names. */
  observations?: boolean | string[]
  /**
   * Captures sent as file parts: `c.capture()` handles or their names, or `true` for every
   * capture so far. Jev takes PNG captures; a provider that cannot take files fails the call.
   */
  artifacts?: true | Array<Capture | string>
}

/**
 * Which of the trajectory the judge sees, as an object: `detail` is `'tools'` or `'full'` (unset,
 * what `true` shows), and `agent` and `subagents` whether the agent's own events and its
 * subagents' show, each unless false. Both false is refused: that's `trajectory: false`.
 */
export type TrajectoryView = { detail?: 'tools' | 'full'; agent?: boolean; subagents?: boolean }

/** A judge's or question's `trajectory`: on, a detail, or a `TrajectoryView`. */
export type JudgeTrajectory = boolean | 'tools' | 'full' | TrajectoryView

/** One input turned on: `true`, a mode or a non-empty selection, not `false`. */
type OneInput<I, K extends keyof I> = { [P in K]-?: Exclude<I[P], false | undefined> }

/** At least one of `I`'s keys turned on. */
type AtLeastOneInput<I> = { [K in keyof I]-?: OneInput<I, K> & Omit<I, K> }[keyof I]

/** The inputs one judge call saw, every key set (`false` when off); `artifacts` is recorded apart. */
export type ResolvedJudgeStateOptions = {
  task: boolean
  output: boolean
  files: boolean
  diff: boolean | string[]
  contents: string[]
  trajectory: JudgeTrajectory
  turns: 'last' | 'all'
  checks: boolean | string[]
  /** Set only when the call turned it on, so never `false` as written. */
  observations?: boolean | string[]
}

export type Verdict = {
  verdict: 'pass' | 'fail'
  /** The judge's probability that the answer is yes, from 0 to 1. */
  score: number
  threshold: number
  question: string
  model: string
  /** The model id the provider says served the call, when it reports one. */
  resolvedModel?: string
  /** The gateway from the config's `gateway` list the call went through; unset without one. */
  gateway?: GatewayName
  /** The upstream provider the gateway says served the call (OpenRouter's); unset when it names none. */
  upstream?: string
  /** What the gateway says the call cost, in US dollars (OpenRouter's `usage.cost`); unset when it names none. */
  costUsd?: number
  /** Captures this call sent the judge as file parts, when any. */
  artifacts?: JudgeArtifactRef[]
}

/**
 * A recorded judge call that failed (the provider's error, after any retries).
 */
type JudgeFailure = Omit<
  Verdict,
  'verdict' | 'score' | 'resolvedModel' | 'upstream' | 'costUsd'
> & {
  verdict: 'error'
  score: null
  error: string
}

/**
 * What an eval's body gets. The sandbox and the agent session start on the first call that needs
 * them (`send`, `exec`, `readFile`, `writeFile`, `serve` or `capture`), once however many ask.
 */
export type TrialContext = {
  /** Sends the next turn of this eval's agent session. */
  send(prompt: string): Promise<Turn>
  /**
   * Runs `command` in the sandbox. With `retries`, a non-zero exit runs it again, up to that
   * many extra times, `interval` ms apart; it resolves with the last try. `env` adds variables
   * for this command only. `label` names the result the record keeps.
   */
  exec(command: string, options?: ExecOptions & { background?: false }): Promise<ExecResult>
  exec(command: string, options: { background: true; env?: ExecEnv }): Promise<BackgroundHandle>
  exec(
    command: string,
    options?: ExecOptions & { background?: boolean },
  ): Promise<ExecResult | BackgroundHandle>
  /**
   * Starts `command` in the background with `PORT` set to `port`, or to a port reeval allocates,
   * and returns once it listens. Without `port`, a command that listens on one new port instead
   * (Vite's 5173) gets that one; several new ports, none of them `PORT`, or an exit first, throw
   * with its last output.
   */
  serve(command: string, port?: number): Promise<ServeHandle>
  /** Starts `service` if it isn't running and resolves once it's ready; the same handle each call. */
  service(service: Service): Promise<ServiceHandle>
  /**
   * Screenshots a path on a tunneled sandbox port and writes `artifacts/<name>.png`.
   * First argument is the container port or a `ServeHandle` from `c.serve`.
   * `instructions` runs a vision journey on that same tab first.
   */
  capture(target: number | ServeHandle, options?: CaptureCall): Promise<Capture>
  /** Workspace-relative, or `~/` for the home directory; `null` when there's no such file. */
  readFile(path: string): Promise<string | null>
  /**
   * Writes a file into the sandbox (workspace-relative, or `~/`), creating its directories.
   * Later turns' `diff` leaves it out, as it does the environment's files, but shows any change
   * made to it afterwards.
   */
  writeFile(path: string, contents: string | Uint8Array): Promise<void>
  /**
   * Records a fact about the trial under `name`, such as what the agent installed. It never
   * affects the outcome. Calling it again with a name replaces its value. The value is JSON, and
   * is masked like the rest of the record.
   */
  observe(name: string, value: JSONValue): void
  /**
   * Asks a decision model the `questions` about `state`, for the task to act on: the AI SDK's
   * `experimental_decide` on the call's `model`, else `decide.model`, else `analysis.model`, with
   * the trial's signal. State and questions are masked first, and the call is recorded in the
   * trajectory; it's never graded, and its tokens never count as the agent's. A provider failure,
   * after the AI SDK's retries, fails the trial as an infrastructure error.
   */
  decide<const QUESTIONS extends Record<string, Experimental_DecisionQuestion>>(
    call: DecideCall<QUESTIONS>,
  ): Promise<DecideResult<QUESTIONS>>
  /**
   * The judge's inputs as decision state: one JSON part with the keys a judge sees, masked as
   * the judge's are. `output`, `diff` and `trajectory` read the latest turn, or `on`.
   */
  state(inputs: StateInputs): Promise<Experimental_DecisionStatePart[]>
  /** A capture as an image file part of decision state: a `c.capture()` result or its name. */
  part(capture: Capture | string): Experimental_DecisionStatePart
  /** Every turn so far, oldest first. */
  readonly turns: readonly Turn[]
  /** Aborted on timeout or Ctrl-C. */
  readonly signal: AbortSignal
  /** Which cell of the matrix this trial is, and its run number (from 1). */
  readonly trial: { id: string; cell: Cell; n: number }
}
export type EvalFn = (c: TrialContext) => Promise<void>

/** `c.decide()`'s call: `experimental_decide`'s options, with reeval's model and state. */
export type DecideCall<QUESTIONS extends Record<string, Experimental_DecisionQuestion>> = {
  /** The decision model; default `decide.model`, then `analysis.model`. */
  model?: DecideModel
  /** What the model decides about: a string, a JSON object or parts (`c.state()`, `c.part()`). */
  state: Experimental_DecisionState | PromiseLike<Experimental_DecisionState>
  /** The questions, by id. */
  questions: QUESTIONS
  /** Passed to the provider as it is. */
  providerOptions?: Record<string, Record<string, JSONValue>>
}

/** What `c.decide()` returns: `experimental_decide`'s result. */
export type DecideResult<QUESTIONS extends Record<string, Experimental_DecisionQuestion>> = Pick<
  Experimental_DecisionResult<QUESTIONS>,
  'answers' | 'usage' | 'warnings' | 'providerMetadata' | 'response'
>

/** What `c.state()` shows: the judge's inputs of the same names. */
export type StateInputs = Pick<
  JudgeInputs,
  'output' | 'diff' | 'contents' | 'observations' | 'trajectory'
> & {
  /** The turn `output`, `diff` and `trajectory` read instead of the latest. */
  on?: Turn
}

/**
 * One case of an eval with `cases`: an object whose `key` names it in the output and the record,
 * its trials `<eval>#<key>`. The key is 1–80 characters, with no surrounding whitespace, `#`,
 * `›` or control characters, and unique within the eval.
 */
export type Case<T = unknown> = { key: string } & T

/** The body of an eval with `cases`: the trial and its case. */
export type CaseFn<T> = (c: TrialContext, item: Case<T>) => Promise<void>

/**
 * One eval over several inputs: each case runs the body with every cell and run, and the cases
 * pool into one pass rate (and, with `compare`, one lift paired by case). Per eval only.
 */
export type CaseOptions<T> = {
  /** The inputs, each an object of JSON data with its `key`; the body gets one as its second argument. */
  cases: readonly Case<T>[]
  /**
   * Which case and environment pairs run, decided at plan time. It sees each environment's
   * `traits`, and with `compare` the baseline, whose answer holds for every variant. Reading
   * `harness` decides each harness on its own. The pairs it leaves out are listed in `--dry-run`
   * and the record's `excluded`.
   */
  where?: Where<T>
}

/** Filter facts about an environment, for `where`: never sent to the agent, never prompt data. */
export type Traits = Readonly<Record<string, string | readonly string[]>>

/**
 * One `--trait key=value`, or one key of a profile's `limit.traits`: a cell matches when its
 * baseline's trait equals one of `values` or, for a list trait, contains one. Every filter must
 * match.
 */
export type TraitFilter = {
  key: string
  values: string[]
  /** As the plan and refusals name it: `--trait lang=ts`. */
  by: string
}

/** `where`'s predicate: true runs the case on that environment (and harness). */
export type Where<T> = (pair: {
  case: Case<T>
  environment: {
    readonly name: string
    /** The environment's traits; reading a key that no listed environment defines is refused. */
    readonly traits: Readonly<Record<string, string | readonly string[] | undefined>>
  }
  /** The harness id; reading it decides each harness on its own. */
  readonly harness: string
}) => boolean

/** A case and environment pair `where` left out. */
export type ExcludedPair = {
  /** The case key. */
  case: string
  environment: string
  /** Set only when `where` read the harness. */
  harness?: string
}

/** A canned agent for tests and dry runs, made by `fakeAgent()` in `reeval/agent`. */
export type FakeAgent = {
  harness: 'fake'
  /**
   * The gateway this harness's model calls go through, by name. It skips the config's `gateway`
   * fallback: the plan refuses a gateway that isn't listed or can't serve this harness.
   */
  gateway?: GatewayName
  /** Cell id; defaults to `fake`. */
  id?: string
  /** Files the fake agent writes into the sandbox on every turn. */
  files?: Record<string, string>
  /** The fake agent's final message on every turn; default `Done.`. */
  text?: string
  /** Simulated turn length, honors the abort signal. */
  delayMs?: number
  /** Sits out `delayMs` even after an abort, like an agent that doesn't stop when it's told to. */
  ignoreAbort?: boolean
  /**
   * Each turn's recorded agent time, exactly, whatever the wall clock says: a test can compare
   * agent time without scheduling jitter, which four trials a side can tell apart.
   */
  turnMs?: number
  /** Throw before the first turn starts, to simulate an infra failure. */
  failWith?: string
  /** The first this many session starts of a trial never become ready, even when aborted (`true`: every one). */
  startHangs?: number | true
  /**
   * A shell command the fake agent runs as its session starts, once per sandbox, as a real
   * adapter's bootstrap installs its CLI: `tart()` bakes it into the image it clones, as it does a
   * real harness's, so a trial there finds it done.
   */
  bootstrap?: string
  /** A reasoning block at the start of every turn. */
  reasoning?: string
  /**
   * The model the fake agent says served each turn, as a real harness reports its resolved model
   * and variant (`composer-2.5[fast=true]`); unset, it reports none.
   */
  servedModel?: string
  /**
   * Requested reasoning effort, recorded as `effort` on the cell. Use `servedModel` for what the
   * turn reports (`fake-1[effort=medium]`). Fast is not this.
   */
  effort?: string
  /**
   * Tool calls the fake agent reports on every turn, before writing files. `ok` defaults to true;
   * null reports a call whose result never came. `durationMs` defaults to 0; null reports a call
   * whose end the harness never said.
   */
  tools?: Array<{
    tool: string
    input: unknown
    output: unknown
    ok?: boolean | null
    durationMs?: number | null
  }>
  /**
   * Subagents the fake agent spawns on every turn, each with an `Agent` call, after its `tools`.
   * A `streamed` one (the default) reports its writes as `file-edit` events tagged with that call;
   * a `none` one writes its files unreported. Each subagent's `usage` is added to the turn's, as
   * a harness that reports its agent's own usage only has it added; one without `usage` has
   * none it can read. `status` defaults to `completed`; null is a subagent still running when
   * the turn ended.
   */
  subagents?: Array<{
    prompt: string
    agent?: string
    files?: Record<string, string>
    text?: string
    events?: 'streamed' | 'none'
    usage?: { input: number; output: number }
    status?: 'completed' | 'failed' | 'canceled' | null
  }>
  /** Files and message used instead when the environment gives the agent a skill. */
  withSkill?: { files?: Record<string, string>; text?: string }
  /** Chance (0–1) that a trial writes no files and says so, for flaky pass rates. */
  flakeRate?: number
  /** US dollars the fake agent says every turn cost, as a harness that reports its cost does; 0 reports none. */
  costUsd?: number
  /** Tokens the fake agent reports for every turn, as `turn.usage`; without it, null. */
  usage?: {
    input: number
    output: number
    cacheRead: number
    cacheWrite: number
    reasoning: number | null
  }
  /**
   * Real sandbox actions, one list per `c.send` (the last list repeats), run in order before
   * `files`. `exec` runs as the agent: with the sandbox's own variables, none of the checks'.
   */
  script?: FakeScriptStep[][]
  /** The most trials on this harness kind at once, across the run. */
  maxConcurrent?: number
  /**
   * How long the harness's session may take to become ready (its bootstrap and first session)
   * before the trial is an infra error, after one retry; default 90s.
   */
  startTimeout?: Duration
  /**
   * Behave like this agent: its image, and where it reads rules and skills (`CLAUDE.md` and
   * `.claude/skills` for `claude-code`, `~/.gemini/config/skills` for `antigravity`,
   * `~/.config/opencode/skills` for `opencode`, Goose's private home for `goose`,
   * `~/.pi/agent/skills` for `pi`, `~/.agents/skills` for `codex`, fx's private home for
   * `fx`, Grok's private home for `grok-build`). Defaults to the fake's own (`AGENTS.md`,
   * `.agents/skills`) in Cursor's image.
   */
  layout?:
    | 'cursor'
    | 'claude-code'
    | 'antigravity'
    | 'opencode'
    | 'goose'
    | 'pi'
    | 'codex'
    | 'fx'
    | 'grok-build'
  /**
   * In Docker, broker the key of the agent `layout` names (`OPENAI_API_KEY` for `codex`, Cursor's
   * when unset) on that agent's endpoints, as its adapter does; OpenCode, Goose and pi take their
   * model's provider's key, so with their layouts it's `FAKE_AGENT_API_KEY`, on no endpoint. The key stays on the host, and
   * `exec` steps get a placeholder in its variable, which the egress gateway swaps in on those
   * endpoints when sent as `Authorization: Bearer <placeholder>`, and refuses on any other request.
   * For an agent whose bridge is a server in the sandbox (Claude Code, OpenCode, Goose, fx, Grok
   * Build), it also serves on the session's first exposed port and reaches it from the host, as
   * that adapter's start does.
   */
  brokers?: true
}
/**
 * One action of a scripted fake agent. `exec` is reported as a `shell` tool call whose output is
 * the command's stdout, `write` as file edits, and `reply` is the turn's final message. `mcp`
 * (`'<server>/<tool>'`) starts the environment's stdio MCP server in the sandbox, as an agent
 * would, and calls the tool with no arguments; it's reported as `mcp__<server>__<tool>`.
 * `error` ends the turn there with status `error` and that message, as a provider error would; one
 * worded as a provider's credit, quota or rate limit makes the trial an infra error.
 * `refuseKey` ends it as the model API rejecting the key in that variable would, which makes the
 * trial an infra error.
 */
export type FakeScriptStep =
  | { exec: string }
  | { write: Record<string, string> }
  | { reply: string }
  | { mcp: string }
  | { error: string }
  | { refuseKey: string }
/**
 * Cursor's agent through the Cursor TypeScript SDK's local runtime
 * (`@reeval/harness-cursor-sdk`), made by `cursor()`. It reports each turn's tokens.
 */
export type CursorAgent = Pick<HarnessOptions, 'instructions'> & {
  harness: 'cursor'
  /**
   * The gateway this harness's model calls go through, by name. It skips the config's `gateway`
   * fallback: the plan refuses a gateway that isn't listed or can't serve this harness.
   */
  gateway?: GatewayName
  /** A model id `Cursor.models.list()` returns for the key, e.g. `composer-2.5`. */
  model: string
  /**
   * Model parameters, e.g. `{ fast: 'true' }`. Unset ones take the default variant in Cursor's
   * model catalog, sent explicitly, except `fast`, which is `false` wherever the model takes it.
   */
  params?: Record<string, string>
  /**
   * Reasoning effort, mapped onto the catalog param `Cursor.models.list()` names for this model
   * (`reasoning_effort`, `effort`, …). Not Fast: that stays `params.fast`.
   */
  effort?: string
  /** Cell id; defaults to `cursor:<model>`, or `cursor:<model>[effort=<value>]` when `effort` is set. */
  id?: string
  /** The most Cursor trials at once, across the run, e.g. for the account's rate limits. */
  maxConcurrent?: number
  /**
   * How long the harness's session may take to become ready (its bootstrap and first session)
   * before the trial is an infra error, after one retry; default 90s.
   */
  startTimeout?: Duration
}
/** Reasoning effort the Claude Code Agent SDK `/effort` control takes. */
export type ClaudeCodeEffort = 'low' | 'medium' | 'high' | 'xhigh' | 'max'

/** Claude Code through `@ai-sdk/harness-claude-code`, made by `claudeCode()`. */
export type ClaudeCodeAgent = Pick<
  HarnessOptions,
  'instructions' | 'systemPrompt' | 'tools' | 'commands'
> & {
  harness: 'claude-code'
  /**
   * The gateway this harness's model calls go through, by name. It skips the config's `gateway`
   * fallback: the plan refuses a gateway that isn't listed or can't serve this harness.
   */
  gateway?: GatewayName
  /** A model id or alias the `claude` CLI accepts, e.g. `claude-sonnet-5` or `sonnet`. */
  model: string
  /**
   * Reasoning effort the Agent SDK `/effort` control takes: `low`, `medium`, `high`,
   * `xhigh` (Extra in the UI) or `max`.
   */
  effort?: ClaudeCodeEffort
  /** Cell id; defaults to `claude-code:<model>`, or `claude-code:<model>[effort=<value>]` when `effort` is set. */
  id?: string
  /** The most Claude Code trials at once, across the run, e.g. for the account's rate limits. */
  maxConcurrent?: number
  /**
   * How long the harness's session may take to become ready (its bootstrap and first session)
   * before the trial is an infra error, after one retry; default 90s.
   */
  startTimeout?: Duration
}
/** The Antigravity CLI through `@reeval/harness-antigravity`, made by `antigravity()`. */
export type AntigravityAgent = Pick<HarnessOptions, 'instructions'> & {
  harness: 'antigravity'
  /**
   * The gateway this harness's model calls go through, by name. It skips the config's `gateway`
   * fallback: the plan refuses a gateway that isn't listed or can't serve this harness.
   */
  gateway?: GatewayName
  /** A model slug `agy models` lists for a Gemini API key, e.g. `gemini-3.8-flash-medium`. */
  model: string
  /**
   * Reasoning effort passed as `agy --effort`, e.g. `low`, `medium`, `high` or `max`. The
   * slug's `-low`/`-medium`/`-high` suffix is the same knob baked into `model`.
   */
  effort?: string
  /** Cell id; defaults to `antigravity:<model>`, or `antigravity:<model>[effort=<value>]` when `effort` is set. */
  id?: string
  /** The most Antigravity trials at once, across the run, e.g. for the key's rate limits. */
  maxConcurrent?: number
  /**
   * How long the harness's session may take to become ready (its bootstrap and first session)
   * before the trial is an infra error, after one retry; default 90s.
   */
  startTimeout?: Duration
}
/**
 * OpenCode through `@reeval/harness-opencode` (`opencode acp`), made by `opencode()`. It runs
 * on any provider whose key OpenCode sends in a header on known hosts, with that provider's key,
 * and reports no usage (its ACP server counts one call).
 */
export type OpenCodeAgent = Pick<
  HarnessOptions,
  'instructions' | 'systemPrompt' | 'tools' | 'commands'
> & {
  harness: 'opencode'
  /**
   * The gateway this harness's model calls go through, by name. It skips the config's `gateway`
   * fallback: the plan refuses a gateway that isn't listed or can't serve this harness.
   */
  gateway?: GatewayName
  /**
   * OpenCode's model id, `<provider>/<model>`, e.g. `google/gemini-3.8-flash` or
   * `anthropic/claude-haiku-4-5`; the provider picks the key.
   */
  model: string
  /**
   * Reasoning effort for that provider: `options.reasoningEffort` (OpenAI) or `options.thinking`
   * (Anthropic). Values are whatever that provider takes.
   */
  effort?: string
  /** Cell id; defaults to `opencode:<model>`, or `opencode:<model>[effort=<value>]` when `effort` is set. */
  id?: string
  /** The most OpenCode trials at once, across the run, e.g. for the key's rate limits. */
  maxConcurrent?: number
  /**
   * How long the harness's session may take to become ready (its bootstrap and first session)
   * before the trial is an infra error, after one retry; default 90s.
   */
  startTimeout?: Duration
}
/**
 * Goose through `@reeval/harness-goose` (`goose acp`), made by `goose()`. It runs a model on its
 * provider's key, and reads each turn's usage from Goose's `usage_ledger` (its ACP server counts
 * one call).
 */
export type GooseAgent = Pick<HarnessOptions, 'instructions'> & {
  harness: 'goose'
  /**
   * The gateway this harness's model calls go through, by name. It skips the config's `gateway`
   * fallback: the plan refuses a gateway that isn't listed or can't serve this harness.
   */
  gateway?: GatewayName
  /**
   * `<provider>/<model>`: Goose's `google`, `anthropic`, `openai` or `xai` provider on its own key,
   * or the gateway's id on `vercel()` and `openrouter()`, e.g. `google/gemini-3.8-flash`.
   */
  model: string
  /**
   * Reasoning effort as `GOOSE_THINKING_EFFORT`, e.g. `off`, `low`, `medium`, `high` or `max`.
   */
  effort?: string
  /** Cell id; defaults to `goose:<model>`, or `goose:<model>[effort=<value>]` when `effort` is set. */
  id?: string
  /** The most Goose trials at once, across the run, e.g. for the key's rate limits. */
  maxConcurrent?: number
  /**
   * How long the harness's session may take to become ready (its bootstrap and first session)
   * before the trial is an infra error, after one retry; default 90s.
   */
  startTimeout?: Duration
}
/**
 * pi through `@reeval/harness-pi` (`pi --mode json` in the sandbox), made by `pi()`. It runs a
 * model on its provider's key and reports each model call's tokens. It takes stdio and
 * HTTP MCP servers, not SSE ones.
 */
export type PiAgent = Pick<
  HarnessOptions<Exclude<ToolName, 'webSearch'>>,
  'instructions' | 'systemPrompt' | 'tools' | 'commands'
> & {
  harness: 'pi'
  /**
   * The gateway this harness's model calls go through, by name. It skips the config's `gateway`
   * fallback: the plan refuses a gateway that isn't listed or can't serve this harness.
   */
  gateway?: GatewayName
  /**
   * `<provider>/<model>`: one of pi's providers whose key it sends in a header on a fixed host, or
   * the gateway's id on `vercel()` and `openrouter()`, e.g. `google/gemini-3.8-flash`.
   */
  model: string
  /**
   * Reasoning effort, passed as pi's `--thinking` (the CLI's name). Values are whatever that
   * flag takes, e.g. `off`, `minimal`, `low`, `medium`, `high`, `xhigh` or `max`.
   */
  effort?: string
  /** Cell id; defaults to `pi:<model>`, or `pi:<model>[effort=<value>]` when `effort` is set. */
  id?: string
  /** The most pi trials at once, across the run, e.g. for the key's rate limits. */
  maxConcurrent?: number
  /**
   * How long the harness's session may take to become ready (its bootstrap and first session)
   * before the trial is an infra error, after one retry; default 90s.
   */
  startTimeout?: Duration
}
/**
 * OpenAI's Codex CLI through `@reeval/harness-codex` (`codex exec --json`), made by `codex()`.
 * It runs OpenAI models on an OpenAI API key and reports each turn's tokens, reasoning included.
 */
export type CodexAgent = Pick<HarnessOptions, 'instructions' | 'systemPrompt'> & {
  harness: 'codex'
  /**
   * The gateway this harness's model calls go through, by name. It skips the config's `gateway`
   * fallback: the plan refuses a gateway that isn't listed or can't serve this harness.
   */
  gateway?: GatewayName
  /** An OpenAI model id Codex runs on the Responses API, e.g. `gpt-5.6-luna`. */
  model: string
  /**
   * Reasoning effort as Codex's `model_reasoning_effort`, e.g. `low`, `medium`, `high`,
   * `xhigh`, `max` or `ultra`.
   */
  effort?: string
  /** Cell id; defaults to `codex:<model>`, or `codex:<model>[effort=<value>]` when `effort` is set. */
  id?: string
  /** The most Codex trials at once, across the run, e.g. for the key's rate limits. */
  maxConcurrent?: number
  /**
   * How long the harness's session may take to become ready (its bootstrap and first session)
   * before the trial is an infra error, after one retry; default 90s.
   */
  startTimeout?: Duration
}
/**
 * fx through `@reeval/harness-fx` (`fx acp`), made by `fx()`. It runs on Vercel AI Gateway or
 * OpenAI's API by the model id, or on OpenRouter or Vertex AI, and reports each turn's tokens.
 */
export type FxAgent = Pick<HarnessOptions, 'instructions'> & {
  harness: 'fx'
  /**
   * The gateway this harness's model calls go through, by name. It skips the config's `gateway`
   * fallback: the plan refuses a gateway that isn't listed or can't serve this harness.
   */
  gateway?: GatewayName
  /**
   * A Vercel AI Gateway model id, `<provider>/<model>`, run on fx's `gateway` provider with
   * `AI_GATEWAY_API_KEY`, e.g. `anthropic/claude-sonnet-5`; or a bare OpenAI model id, run on
   * OpenAI's Chat Completions API with `OPENAI_API_KEY`, e.g. `gpt-5.5`. On `openrouter()`, either
   * runs on OpenRouter's Chat Completions API with `OPENROUTER_API_KEY`, a bare id as `openai/<id>`.
   * On `vertex()`, a Gemini model id, `google/<id>` or a bare `gemini-…` id, run on Vertex AI's
   * Chat Completions endpoint, e.g. `google/gemini-3.8-flash`.
   */
  model: string
  /**
   * Reasoning effort, sent as `reasoning_effort` on each model call; only on `vertex()`, since fx
   * sends none itself. Values are what the model takes there, e.g. `low`, `medium` or `high`.
   */
  effort?: string
  /** Cell id; defaults to `fx:<model>`, or `fx:<model>[effort=<value>]` when `effort` is set. */
  id?: string
  /** The most fx trials at once, across the run, e.g. for the key's rate limits. */
  maxConcurrent?: number
  /**
   * How long the harness's session may take to become ready (its bootstrap and first session)
   * before the trial is an infra error, after one retry; default 90s.
   */
  startTimeout?: Duration
}
/**
 * xAI's Grok Build through `@reeval/harness-grok-build` (`grok agent stdio`), made by
 * `grokBuild()`. It runs xAI models on an xAI API key and reports each turn's tokens.
 */
export type GrokBuildAgent = Pick<HarnessOptions, 'instructions'> & {
  harness: 'grok-build'
  /**
   * The gateway this harness's model calls go through, by name. It skips the config's `gateway`
   * fallback: the plan refuses a gateway that isn't listed or can't serve this harness.
   */
  gateway?: GatewayName
  /** An xAI model id Grok Build runs on the xAI API, e.g. `grok-4.6`. */
  model: string
  /**
   * Reasoning effort as Grok's `default_reasoning_effort`, e.g. `low`, `medium` or `high`, for a
   * model that takes one.
   */
  effort?: string
  /** Cell id; defaults to `grok-build:<model>`, or `grok-build:<model>[effort=<value>]` when `effort` is set. */
  id?: string
  /** The most Grok Build trials at once, across the run, e.g. for the key's rate limits. */
  maxConcurrent?: number
  /**
   * How long the harness's session may take to become ready (its bootstrap and first session)
   * before the trial is an infra error, after one retry; default 90s.
   */
  startTimeout?: Duration
}
/**
 * A gateway the config lists by name: `direct` is each provider's own key, as without `gateway`;
 * `vercel` is Vercel AI Gateway; `openrouter` is OpenRouter; `vertex` is
 * Google Cloud's Vertex AI.
 */
export type GatewayName = 'direct' | 'vercel' | 'openrouter' | 'vertex'

/**
 * Each provider's own key: made by `direct()` in `reeval/gateway`. Every `gateway` list ends with
 * it unless it's listed elsewhere, where it's tried in that place.
 */
export type DirectGatewayDescriptor = {
  kind: 'direct'
  /**
   * `false` turns off the fallback to each provider's own key, so a cell no other gateway in the
   * list serves is refused at plan time. Default `true`.
   */
  enabled?: boolean
}

/**
 * Vercel AI Gateway, with `AI_GATEWAY_API_KEY` (else `VERCEL_OIDC_TOKEN`): made by `vercel()` in
 * `reeval/gateway`. It serves Claude Code, Codex, Goose, pi, OpenCode, fx and Grok Build.
 */
export type VercelGatewayDescriptor = {
  kind: 'vercel'
}

/**
 * OpenRouter, with `OPENROUTER_API_KEY`: made by `openrouter()` in `reeval/gateway`. It serves
 * Claude Code, Codex, Goose, OpenCode, fx, Grok Build and pi.
 */
export type OpenRouterGatewayDescriptor = {
  kind: 'openrouter'
  /**
   * Let OpenRouter fail over to another upstream provider when the one it picked can't serve a
   * call. Off by default, so reeval's own calls (the judge, analysis, compare questions and
   * captures) send `allow_fallbacks: false`. The harnesses' calls take OpenRouter's own routing
   * either way.
   */
  fallbacks?: boolean
}

/**
 * Google Cloud's Vertex AI, on Application Default Credentials: made by `vertex()` in
 * `reeval/gateway`.
 */
export type VertexGatewayDescriptor = {
  kind: 'vertex'
  /** The Google Cloud project the calls are billed to; defaults to `GOOGLE_CLOUD_PROJECT`. */
  project?: string
  /** The region the models are called in, e.g. `us-east5`; defaults to `global`. */
  location?: string
  /** A region per publisher, where it differs from `location`, e.g. `{ anthropic: 'us-east5' }`. */
  regions?: Partial<Record<VertexPublisher, string>>
}

/** One entry of the config's `gateway` list. */
export type GatewayDescriptor =
  | DirectGatewayDescriptor
  | VercelGatewayDescriptor
  | OpenRouterGatewayDescriptor
  | VertexGatewayDescriptor

/**
 * A `gateway` entry as data (`reeval.yaml`): its name, a one-key map from its name to its
 * settings, or the descriptor itself.
 */
export type GatewayEntryData =
  | GatewayName
  | { direct: Omit<DirectGatewayDescriptor, 'kind'> }
  | { vercel: Omit<VercelGatewayDescriptor, 'kind'> }
  | { openrouter: Omit<OpenRouterGatewayDescriptor, 'kind'> }
  | { vertex: Omit<VertexGatewayDescriptor, 'kind'> }
  | GatewayDescriptor

/** A real coding agent, driven through its AI SDK harness adapter. */
export type RealAgent =
  | CursorAgent
  | ClaudeCodeAgent
  | AntigravityAgent
  | OpenCodeAgent
  | GooseAgent
  | PiAgent
  | CodexAgent
  | FxAgent
  | GrokBuildAgent
/** The agent a trial runs: a real harness, or the fake one. */
export type Agent = FakeAgent | RealAgent

/** A temp directory on the host instead of a container, made by `fakeSandbox()`. */
export type FakeSandboxDescriptor = {
  kind: 'fake'
  /** Cell id; defaults to `fake`. */
  id?: string
  /** Parent directory for the per-eval workspace (defaults to the OS temp dir). */
  dir?: string
  /** The most trials on this sandbox kind at once, across the run. */
  maxConcurrent?: number
}
/** A local Docker container, made by `docker()`, or a Podman one, made by `podman()`. */
export type DockerSandboxDescriptor = {
  kind: 'docker'
  /** The container CLI the sandbox runs on: `podman` for `podman()`, Docker when unset. */
  engine?: 'docker' | 'podman'
  /**
   * Cell id; defaults to `docker` (`podman`), or `docker:<image>` for other images, plus an
   * install hash.
   */
  id?: string
  /** An image that already has the harness baked in, used as is. */
  image?: string
  /** A Debian or Ubuntu based toolchain image; reeval bakes Node and the harness on top, cached. */
  from?: string
  /**
   * A Dockerfile, absolute or relative to the directory of the file it's written in, built from its
   * directory with `REEVAL_BASE` set to reeval's sandbox image and cached by content hash.
   */
  dockerfile?: string
  /** Baked onto the sandbox image in one build container: in order, no secrets, no workspace. */
  install?: InstallStep[]
  /** The most Docker sandboxes at once, across the run, whatever their image. */
  maxConcurrent?: number
  /**
   * Run the agent, setup steps and checks as root, with the capabilities `apt-get` needs, instead
   * of the unprivileged `reeval` user. For evals that install system packages at run time.
   */
  root?: boolean
  /** Linux capabilities to add back, e.g. `['NET_RAW']`; every other one is dropped. */
  capabilities?: string[]
  /**
   * Host devices to pass in, by name: `'kvm'` is `/dev/kvm`, read-write, with its group added so
   * the sandbox user can open it. Docker and Podman on this machine only.
   */
  devices?: 'kvm'[]
  /** The container's memory: `'4g'` (default), `'512m'`, or bytes. */
  memory?: string | number
  /**
   * Swap on top of `memory`, in the same units. Default: as much as `memory`; `0` makes `memory`
   * the hard ceiling. A host without swap has none to give.
   */
  swap?: string | number
  /** CPUs the container may use, fractions allowed. Default 2, capped at the Docker host's. */
  cpus?: number
  /** Processes and threads at once. Default 1024. */
  pids?: number
}
/** A macOS VM on this Mac, cloned from `image` for each trial by Tart, made by `tart()`. */
export type TartSandboxDescriptor = {
  kind: 'tart'
  /** Cell id; defaults to `tart:<image>`, the image's last path segment. */
  id?: string
  /**
   * The VM each trial clones: an OCI image such as
   * `ghcr.io/cirruslabs/macos-sequoia-base:latest`, or a local VM's name. Tart must have it
   * before the run: `reeval image build` (or `tart pull`) pulls it, and `reeval run` refuses one
   * `tart list` doesn't show.
   */
  image: string
  /**
   * The most Tart VMs at once, across the run: 1 or 2, and 2 when unset, since macOS runs at most
   * two macOS VMs at a time.
   */
  maxConcurrent?: number
  /** CPUs each clone gets; the image's when unset. */
  cpus?: number
  /** Memory each clone gets: `'8g'`, `'4096m'`, or bytes; the image's when unset. */
  memory?: string | number
  /**
   * Reach the VM over SSH when its Tart Guest Agent doesn't answer `tart exec`: as `user`
   * (`admin` when unset), with `key`, a private key the image trusts, absolute or relative to the
   * file it's written in.
   */
  ssh?: { user?: string; key: string }
  /**
   * Macs that run the VMs instead of this machine, each one plain `ssh` reaches without a prompt
   * (an `~/.ssh/config` alias, the agent or a key file; no passwords): `'mac-studio'`,
   * `'runner@mac-mini.local'`, `'ssh://ci@10.0.0.5:2222'` or `{ host, user?, port?, identityFile?, vms? }`.
   * reeval runs `tart` on each over SSH and keeps the egress gateway, and every key, here. Each
   * host needs the image; preflight bakes the harness onto it there. This machine when unset.
   */
  hosts?: TartHost[]
}
/** A Mac that runs `tart()`'s VMs over SSH: an SSH destination, or its parts. */
export type TartHost =
  | string
  | {
      /** The host name, address or `~/.ssh/config` alias. */
      host: string
      /** The login user; `ssh`'s own (the config's, or this machine's user) when unset. */
      user?: string
      /** The SSH port; `ssh`'s own (the config's, or 22) when unset. */
      port?: number
      /** The private key `ssh -i` takes: absolute, or `~/…`; the agent's or the config's when unset. */
      identityFile?: string
      /** The most of reeval's macOS VMs it runs at once: 1 or 2, and 2 when unset. */
      vms?: number
    }
/** A boat.dev machine size: `small` is 2 vCPUs and 4 GB. */
export type BoatMachineType = 'small' | 'default' | 'large' | 'xlarge'
/** The host variable holding a Boat API key, made by `secret.fromEnv`. */
export type BoatApiKey = { kind: 'secret'; from: string }
/**
 * A sandbox placed on boat.dev machines: a `docker()` sandbox on the `boat()` provider.
 *
 * @internal Not part of reeval's public API: `place()` makes it from the sandbox and provider.
 */
export type BoatSandboxDescriptor = {
  kind: 'boat'
  /**
   * Cell id; defaults to `boat`, plus `:<type>` with a `type` and `:<image>` with an image
   * recipe, and an install hash.
   */
  id?: string
  /** The host variable with the Boat API key, read on the host only. */
  apiKey: BoatApiKey
  /**
   * The start of every sandbox name reeval gives Boat, so a run's cleanup finds only its own:
   * lowercase letters, digits and dashes.
   */
  prefix: string
  /** The machine size. Default `small`. */
  type?: BoatMachineType
  /**
   * An image that already has the harness baked in, pulled from its registry on a build VM.
   * Preflight builds the image (reeval's for the harness, with none of `image`, `from`,
   * `dockerfile` or `install`) once into a Boat saved snapshot, and each trial runs in a
   * container of it on a VM started from the snapshot.
   */
  image?: string
  /** A Debian or Ubuntu based toolchain image; reeval bakes Node and the harness on top. */
  from?: string
  /**
   * A Dockerfile, absolute or relative to the directory of the file it's written in, built from its
   * directory with `REEVAL_BASE` set to reeval's sandbox image.
   */
  dockerfile?: string
  /** Baked onto the sandbox image in one build container: in order, no secrets, no workspace. */
  install?: InstallStep[]
  /** The most trials on Boat at once, across the run: machines times `trialsPerMachine`. */
  maxConcurrent?: number
  /**
   * A machine takes another of the run's trials once one ends, in a new container, instead of
   * being deleted. Default false, one trial per slot.
   */
  reuse?: boolean
  /**
   * The trials one machine runs at once, each in a container of its own with its own workspace,
   * home, network and egress gateway. Default 1.
   */
  trialsPerMachine?: number
}
/**
 * A Daytona sandbox size, one of Daytona's default snapshots: `small` is 1 vCPU and 1 GiB,
 * `medium` 2 vCPUs and 4 GiB, `large` 4 vCPUs and 8 GiB.
 */
export type DaytonaSize = 'small' | 'medium' | 'large'
/** The host variable holding a Daytona API key, made by `secret.fromEnv`. */
export type DaytonaApiKey = { kind: 'secret'; from: string }
/**
 * A sandbox placed on Daytona: a `docker()` sandbox on the `daytona()` provider.
 *
 * @internal Not part of reeval's public API: `place()` makes it from the sandbox and provider.
 */
export type DaytonaSandboxDescriptor = {
  kind: 'daytona'
  /** Cell id; defaults to `daytona`, or `daytona:<image>` for a recipe as for `docker()`, then `:<size>` with a `size`. */
  id?: string
  /** The host variable with the Daytona API key, read on the host only. */
  apiKey: DaytonaApiKey
  /**
   * The start of every sandbox name reeval gives Daytona, so a run's cleanup finds only its own:
   * lowercase letters, digits and dashes.
   */
  prefix: string
  /**
   * An image in a registry Daytona can pull, with the harness baked in and a `reeval` user, used as
   * is.
   */
  image?: string
  /**
   * A Debian or Ubuntu based toolchain image in a registry Daytona can pull; reeval bakes Node and
   * the harness on top into a Daytona snapshot, cached by content.
   */
  from?: string
  /**
   * A Dockerfile, absolute or relative to the directory of the file it's written in, that Daytona
   * builds from its directory into a snapshot. `FROM ${REEVAL_BASE}` starts it from reeval's
   * sandbox image; any other base must be Debian or Ubuntu based, and gets Node and the harness
   * baked on top.
   */
  dockerfile?: string
  /** Baked into the image in order, on `from` or reeval's sandbox image: no secrets, no workspace. */
  install?: InstallStep[]
  /** The sandbox size. Default `medium`. */
  size?: DaytonaSize
  /** The most trials on Daytona at once, across the run: machines times `trialsPerMachine`. */
  maxConcurrent?: number
  /**
   * A machine takes another of the run's trials once one ends, instead of being deleted: its
   * user's processes, cron jobs and files are removed and its home put back as the snapshot had
   * it. Default false, one trial per slot.
   */
  reuse?: boolean
  /**
   * The trials one machine runs at once, each as a user of its own with its own home (which
   * each sees at `/home/reeval`), workspace and egress gateway. Default 1. A harness whose bridge
   * takes a fixed port in the machine (Claude Code, OpenCode, Goose, fx, Grok Build) runs one per
   * machine.
   */
  trialsPerMachine?: number
}
/**
 * boat.dev machines that run each trial's sandbox, made by `boat()` from
 * `reeval/provider/boat`.
 */
export type BoatProviderDescriptor = {
  kind: 'boat'
  /** The host variable with the Boat API key, read on the host only. */
  apiKey: BoatApiKey
  /**
   * The start of every machine name reeval gives Boat, so a run's cleanup finds only its own:
   * lowercase letters, digits and dashes.
   */
  prefix: string
  /** The machine size. Default `small`. */
  type?: BoatMachineType
  /**
   * The most trials on Boat at once, across the run: machines times `trialsPerMachine`.
   * The sandbox's `maxConcurrent` when unset.
   */
  maxConcurrent?: number
  /**
   * A machine takes another of the run's trials once one ends, instead of being deleted.
   * Default false, one trial per slot.
   */
  reuse?: boolean
  /**
   * The trials one machine runs at once, each in a container with a network of its own.
   * Default 1.
   */
  trialsPerMachine?: number
}
/**
 * Daytona sandboxes that run each trial's sandbox, made by `daytona()` from
 * `reeval/provider/daytona`.
 */
export type DaytonaProviderDescriptor = {
  kind: 'daytona'
  /** The host variable with the Daytona API key, read on the host only. */
  apiKey: DaytonaApiKey
  /**
   * The start of every sandbox name reeval gives Daytona, so a run's cleanup finds only its own:
   * lowercase letters, digits and dashes.
   */
  prefix: string
  /** The sandbox size. Default `medium`. */
  size?: DaytonaSize
  /**
   * The most trials on Daytona at once, across the run: machines times `trialsPerMachine`.
   * The sandbox's `maxConcurrent` when unset.
   */
  maxConcurrent?: number
  /**
   * A machine takes another of the run's trials once one ends, instead of being deleted, as
   * `boat({ reuse })` does. Default false, one trial per slot.
   */
  reuse?: boolean
  /**
   * The trials one machine runs at once, as `boat({ trialsPerMachine })` does. Default 1.
   */
  trialsPerMachine?: number
}
/**
 * The host variable holding a Vercel API token, made by `secret.fromEnv`.
 * Optional: when omitted, `vercel()` reads `VERCEL_TOKEN` if set, otherwise falls back to
 * `@vercel/sandbox`'s local CLI or OIDC authentication.
 */
export type VercelToken = { kind: 'secret'; from: string }
/**
 * A Vercel Sandbox vCPU count: `1`, or an even number from `2` to `32` (2 GB RAM per vCPU).
 */
export type VercelVcpus =
  | 1
  | 2
  | 4
  | 6
  | 8
  | 10
  | 12
  | 14
  | 16
  | 18
  | 20
  | 22
  | 24
  | 26
  | 28
  | 30
  | 32
/**
 * A sandbox placed on Vercel Sandbox: a `docker()` sandbox on the `vercel()` provider.
 *
 * @internal Not part of reeval's public API: `place()` makes it from the sandbox and provider.
 */
export type VercelSandboxDescriptor = {
  kind: 'vercel'
  /** Cell id; defaults to `vercel`, or `vercel:<image>` for a recipe as for `docker()`, then `:<vcpus>vcpu` with `vcpus`. */
  id?: string
  /**
   * The host variable with the Vercel API token, read on the host only. When omitted, reads
   * `VERCEL_TOKEN` if set, else falls back to `@vercel/sandbox`'s CLI or OIDC auth.
   */
  token?: VercelToken
  /** Vercel team id override; defaults to `VERCEL_TEAM_ID` or local CLI auth. */
  teamId?: string
  /**
   * Vercel project id override; defaults to `VERCEL_PROJECT_ID`, else auto-creates a
   * `reeval-sandbox` project under the team.
   */
  projectId?: string
  /**
   * The start of every sandbox name reeval gives Vercel, so a run's cleanup finds only its own:
   * lowercase letters, digits and dashes.
   */
  prefix: string
  /** An image in a registry that Vercel Sandbox or its pooled Docker engine can pull. */
  image?: string
  /** A Debian or Ubuntu based toolchain image; used in pooled mode (`trialsPerMachine > 1`). */
  from?: string
  /** A Dockerfile path; used in pooled mode (`trialsPerMachine > 1`). */
  dockerfile?: string
  /** Baked into the image in order, on `from` or reeval's sandbox image: no secrets, no workspace. */
  install?: InstallStep[]
  /** vCPU count (`1`, or even `2`..`32`; 2 GB RAM per vCPU). Default `2`. */
  vcpus?: VercelVcpus
  /** Preferred Vercel Sandbox region (for example `'iad1'` or `'sfo1'`). */
  region?: string
  /** Fallback regions tried in order when `region` fails with a capacity error. */
  failoverRegions?: string[]
  /** The most trials on Vercel at once, across the run: machines times `trialsPerMachine`. */
  maxConcurrent?: number
  /**
   * A machine takes another of the run's trials once one ends, instead of being stopped.
   * Default false, one trial per slot.
   */
  reuse?: boolean
  /**
   * The trials one machine runs at once. Default `1` (1:1 Firecracker microVM); values `2`..`8`
   * run a pooled Docker-enabled VM snapshot with one container per trial.
   */
  trialsPerMachine?: number
}
/**
 * Vercel Sandboxes that run each trial's sandbox, made by `vercel()` from
 * `reeval/provider/vercel`.
 */
export type VercelProviderDescriptor = {
  kind: 'vercel'
  /**
   * The host variable with the Vercel API token, read on the host only. When omitted, reads
   * `VERCEL_TOKEN` if set, else falls back to `@vercel/sandbox`'s CLI or OIDC auth.
   */
  token?: VercelToken
  /** Vercel team id override; defaults to `VERCEL_TEAM_ID` or local CLI auth. */
  teamId?: string
  /**
   * Vercel project id override; defaults to `VERCEL_PROJECT_ID`, else auto-creates a
   * `reeval-sandbox` project under the team.
   */
  projectId?: string
  /**
   * The start of every sandbox name reeval gives Vercel, so a run's cleanup finds only its own:
   * lowercase letters, digits and dashes.
   */
  prefix: string
  /** vCPU count (`1`, or even `2`..`32`; 2 GB RAM per vCPU). Default `2`. */
  vcpus?: VercelVcpus
  /** Preferred Vercel Sandbox region (for example `'iad1'` or `'sfo1'`). */
  region?: string
  /** Fallback regions tried in order when `region` fails with a capacity error. */
  failoverRegions?: string[]
  /**
   * The most trials on Vercel at once, across the run: machines times `trialsPerMachine`.
   * The sandbox's `maxConcurrent` when unset.
   */
  maxConcurrent?: number
  /**
   * A machine takes another of the run's trials once one ends, instead of being stopped.
   * Default false, one trial per slot.
   */
  reuse?: boolean
  /**
   * The trials one machine runs at once. Default `1` (1:1 Firecracker microVM); values `2`..`8`
   * run a pooled Docker-enabled VM snapshot with one container per trial.
   */
  trialsPerMachine?: number
}
/** The machines a run's sandboxes run on, made by `boat()`, `daytona()` or `vercel()`. */
export type ProviderDescriptor =
  | BoatProviderDescriptor
  | DaytonaProviderDescriptor
  | VercelProviderDescriptor
/** A cloud VM's size: `small` is 2 vCPUs and 4 GB. @internal */
export type CloudMachineSize = 'small' | 'medium' | 'large' | 'xlarge'
/**
 * A VM per trial from reeval's own VM service, made by `cloud()` from `reeval/internal/vm`.
 *
 * @internal Not part of reeval's public API.
 */
export type CloudSandboxDescriptor = {
  kind: 'cloud'
  /**
   * Cell id; defaults to `cloud`, or `cloud:<size>` with a `size`, plus `:<image>` with an image
   * recipe, and an install hash.
   */
  id?: string
  /** The machine size. Default `small`. */
  size?: CloudMachineSize
  /**
   * An image that already has the harness baked in, pulled from its registry. With any of
   * `image`, `from`, `dockerfile` or `install`, each trial runs in a container of the recipe's
   * image, which each VM pulls or builds as `docker()` does locally as its first trial starts:
   * without `reuse`, that's every trial.
   */
  image?: string
  /** A Debian or Ubuntu based toolchain image; reeval bakes Node and the harness on top. */
  from?: string
  /** An absolute path to a Dockerfile, built from its directory with `REEVAL_BASE` set. */
  dockerfile?: string
  /** Baked onto the sandbox image in one build container: in order, no secrets, no workspace. */
  install?: InstallStep[]
  /** Run the agent, setup steps and checks as root in the trial's container, as `docker({ root })` does. */
  root?: boolean
  /** Linux capabilities the trial's container adds back, as `docker({ capabilities })` does. */
  capabilities?: string[]
  /**
   * The trial's container's memory, as `docker({ memory })` sets it; the VM's share per slot when
   * unset. More than that share fails the trial.
   */
  memory?: string | number
  /** Swap on top of `memory`, as `docker({ swap })` sets it. */
  swap?: string | number
  /** CPUs the trial's container may use; the VM's share per slot when unset. */
  cpus?: number
  /** Processes and threads at once in the trial's container. Default 1024. */
  pids?: number
  /** The most trials on cloud VMs at once, across the run: machines times `trialsPerMachine`. */
  maxConcurrent?: number
  /**
   * A machine takes another of the run's trials once one ends, instead of being deleted, as
   * `boat({ reuse })` does. Default false, one trial per slot.
   */
  reuse?: boolean
  /**
   * The trials one machine runs at once, each in a container of its own, as
   * `boat({ trialsPerMachine })` does. Default 1.
   */
  trialsPerMachine?: number
}
/** A sandbox an eval, environment, profile or config sets. */
export type DeclaredSandbox =
  | FakeSandboxDescriptor
  | DockerSandboxDescriptor
  | TartSandboxDescriptor
  | CloudSandboxDescriptor

/** Where a trial runs: its declared sandbox, or the one `place()` made of it on the run's provider. */
export type SandboxDescriptor =
  | DeclaredSandbox
  | BoatSandboxDescriptor
  | DaytonaSandboxDescriptor
  | VercelSandboxDescriptor

/**
 * A host environment variable referenced by name (`{ kind: 'secret', from }`), made by
 * `secret.fromEnv('VAR')`. Accepted by `env`, MCP headers, and host-only provider credentials
 * (`BoatApiKey`, `DaytonaApiKey`, `VercelToken`).
 */
export type SecretRef = {
  kind: 'secret'
  /** The host variable name. */
  from: string
}
/**
 * A host environment variable, redacted everywhere reeval writes and recorded by name only. Made by
 * the `secret` helper of `defineEnvironment` and `defineConfig` callbacks.
 */
export type Secret = {
  kind: 'secret'
  /** The host variable; defaults to the key it's set under. */
  from?: string
  /** When the host variable is unset, skip it (the record says so) instead of failing. */
  optional?: boolean
  /** `agent` (default): the container's environment. `graders`: only `c.exec`, graders and `setup` steps. */
  to?: 'agent' | 'graders'
  /**
   * Brokers the secret: the sandbox gets a per-trial placeholder, and the Docker egress gateway
   * swaps in the real value only on HTTPS requests to these hosts (`*.example.com` for subdomains).
   */
  hosts?: string[]
  /** Where in a request to those hosts the gateway substitutes; defaults to `['header']`. */
  in?: SubstituteIn[]
}
/** `header` values, the `query` string, or the request `body`. */
export type SubstituteIn = 'header' | 'query' | 'body'
export type SecretOptions = {
  optional?: boolean
  to?: 'agent' | 'graders'
  hosts?: readonly string[]
  in?: readonly SubstituteIn[]
}
/** `secret.template('Bearer ${TOKEN}')`: host variables substituted into a string, for MCP headers. */
export type SecretTemplate = {
  kind: 'secret-template'
  /** The string, with `${NAME}` for each host variable to substitute. */
  template: string
}
/** A service's sandbox address (`svc.url`), filled in when reeval builds the sandbox's env. */
export type ServiceUrl = {
  kind: 'service-url'
  /** The `defineService` name of a service the eval declares. */
  service: string
}
/** A variable's value: a literal string, a host secret, or a service's address. */
export type EnvValue = string | Secret | ServiceUrl
/** Environment variables by name. */
export type EnvVars = Record<string, EnvValue>

/** A file on the host, read when a trial starts. Made by the `file` helper. */
export type HostFile = {
  kind: 'file'
  /** Its path on the host, absolute or relative to the directory of the file it's written in. */
  path: string
}

/** Options for the `directory` helper. */
export type DirectoryOptions = {
  /** A workspace-relative directory (or `~/…`) to place the files under, e.g. `'app'`. */
  into?: string
  /**
   * Ordered gitignore-style patterns over paths relative to the directory. A plain pattern
   * includes and a `!pattern` excludes; the last one that matches a file decides. With no plain
   * pattern, every file starts included. Matched with picomatch (`*`, `?`, `**`, `[…]`, `{a,b}`):
   * a pattern with a `/` in it (other than at the end) is anchored to the directory, one without
   * matches a name at any depth, and a trailing `/` matches a directory and everything in it.
   */
  glob?: string[]
  /** `false` walks into `DEFAULT_DIRECTORY_IGNORES` too. `.git` is always skipped. */
  defaultIgnores?: boolean
}

/** An MCP server the agent gets, made by the `mcp` helper: a command in the sandbox, or a URL. */
export type McpServer =
  | {
      kind: 'mcp'
      transport: 'stdio'
      /** The command that starts the server in the sandbox. */
      command: string
      args: string[]
      /** Variables the server process gets. */
      env: EnvVars
    }
  | {
      kind: 'mcp'
      /** Streamable HTTP, or the older SSE transport. */
      transport: 'http' | 'sse'
      url: string
      /** Request headers, with secrets brokered by the egress gateway. */
      headers: Record<string, string | Secret | SecretTemplate>
    }

/** `harness` (default): the agent's own skills, via its adapter. `workspace`: its repo skill dir. */
export type SkillPlacement = 'harness' | 'workspace'

/** Skills to place for the agent, made by the `skill` helper. */
export type SkillSource = { kind: 'skill'; placement: SkillPlacement } & (
  | {
      source: 'local'
      /** A host directory with a `SKILL.md`, or a directory of them. */
      path: string
      /** The skill names to keep; default every one found. */
      only?: string[]
      /** Paths in each skill directory to leave out, gitignore-style. */
      exclude?: string[]
    }
  | {
      source: 'git'
      /** As written: a URL, `github:owner/repo`, or a GitHub `/tree/<ref>/<path>` URL. */
      repo: string
      /** A branch, tag or commit SHA; unset is the remote's `HEAD`. */
      ref?: string
      /** The directory in the repository to read skills from. */
      path?: string
      /** The skill names to keep; default every one found. */
      only?: string[]
      /** Paths in each skill directory to leave out, gitignore-style. */
      exclude?: string[]
    }
  | {
      source: 'registry'
      /** A skills.sh id, `owner/repo@skill`. */
      id: string
      /** A git ref of the skill's repository. */
      version?: string
    }
  | {
      source: 'npm'
      /** A pinned npm package spec. */
      spec: string
      /** The directory in the package to read skills from; default `skills`. */
      path: string
      /** The skill names to keep; default every one found. */
      only?: string[]
      /** Paths in each skill directory to leave out, gitignore-style. */
      exclude?: string[]
    }
  | {
      source: 'inline'
      /** The skill's name, as in `SKILL.md`'s frontmatter. */
      name: string
      /** The skill's description, as in `SKILL.md`'s frontmatter. */
      description: string
      /** The body of `SKILL.md`. */
      content: string
      /** Other files in the skill directory, by relative path. */
      files: Record<string, string>
    }
)

/** A `docker({ install })` command, baked into a cached image layer: no secrets, root, cwd `/`. */
export type InstallStep =
  | string
  | {
      /** The shell command. */
      run: string
      timeout?: Duration
    }
/**
 * Runs in every trial before the agent starts, with secrets, outside the eval timeout: a shell
 * command, or `{ run, timeout?, cwd? }`.
 */
export type SetupStep =
  | string
  | {
      /** The shell command. */
      run: string
      /** Default 5m. */
      timeout?: Duration
      /** Relative to the workspace, or absolute; default the workspace. */
      cwd?: string
    }

/**
 * Where the sandbox may connect: any host over HTTP(S) through the egress gateway (`'proxy'`, the
 * default), anywhere including raw TCP and UDP around the gateway (`'allow-all'`), nowhere
 * (`'deny-all'`), or only the listed hosts (`'*.example.com'` matches subdomains). Under a
 * restricted policy the harness's own hosts, brokered secrets' `hosts` and MCP servers' hosts are
 * allowed too; any other request gets a refusal, and the trial goes on.
 */
export type EgressPolicy = 'proxy' | 'allow-all' | 'deny-all' | { allow: readonly string[] }

/**
 * An egress policy per phase of the trial: `setup` covers its files and setup steps, `agent`
 * the harness's start, every turn and every check after them. A phase it leaves unset keeps the
 * policy it inherits.
 */
export type PhasedEgress = { setup?: EgressPolicy; agent?: EgressPolicy }

/** One policy for the whole trial, or one per phase. */
export type Egress = EgressPolicy | PhasedEgress

/**
 * A git repository (or one directory of it) the workspace starts as, from the `git` helper. `url`
 * is what reeval fetches: the clone URL, or an absolute path for a local repository.
 */
export type GitWorkspace = {
  kind: 'git'
  /** As written: a URL, `github:owner/repo`, or a local path. */
  repo: string
  /** What reeval fetches: the clone URL, or an absolute path for a local repository. */
  url: string
  /** A branch, tag or commit SHA; unset is the remote's `HEAD`. */
  ref?: string
  /** A directory in the repository whose contents become the workspace. */
  path?: string
  /** Give the workspace a `.git`: one commit of the fetched tree, with no remote. */
  init?: boolean
  /** The host variable holding a token for the fetch; read on the host only. */
  token?: string
}

export type GitHelper = (
  repo: string | URL,
  options?: { ref?: string; path?: string; init?: boolean; token?: string },
) => GitWorkspace

/** What an eval runs in: the declarative, phased spec of one environment. */
export type EnvironmentSpec = {
  /**
   * Where the trial runs: `docker()` or `fakeSandbox()`. A child's `extend` / `extendEnvironment`
   * replaces the parent's entirely when it sets one; install is not merged onto the parent image.
   */
  sandbox?: DeclaredSandbox
  /**
   * Human-readable label for reports; when unset the environment `name` is used. A child's replaces
   * its parent's.
   */
  label?: string
  /** Short description shown beside the environment in reports; a child's replaces its parent's. */
  description?: string
  /** The code the workspace starts as, before `files`, `rules` and `setup`; a child's replaces its parent's. */
  workspace?: GitWorkspace
  /** Variables and secrets for the sandbox, merged by name over the parent's. */
  env?: EnvVars
  /**
   * Replaces the inherited policy, per phase: a plain policy sets both, `{ setup, agent }` the
   * phases it names. An `extend` child's replaces its parent's the same way.
   */
  egress?: Egress
  /** Workspace-relative, or `~/` for home. */
  files?: Record<string, string | HostFile>
  /** Project rules, written where the harness's agent reads them: `AGENTS.md`, or `CLAUDE.md` for Claude Code. */
  rules?: string | HostFile
  /** Shell commands run in every trial before the agent starts; a child's run after its parent's. */
  setup?: SetupStep[]
  /** Skills placed for the agent. */
  skills?: SkillSource[]
  /** MCP servers the agent gets, by name. */
  mcp?: Record<string, McpServer>
  /**
   * Plugins in Claude Code's layout, made by the `plugin` helper; a child's replaces its
   * parent's plugin of the same name.
   */
  plugins?: PluginSource[]
  /**
   * Filter facts for `where`, such as `{ stack: 'next' }`: a key to a string or a list of
   * strings. A child's key replaces its parent's value whole; keys it doesn't set are inherited.
   * Recorded on the cell, and never written to the sandbox, the prompt or the judge.
   */
  traits?: Traits
}

/** A plugin to place for the agent, in Claude Code's layout, made by the `plugin` helper. */
export type PluginSource = {
  kind: 'plugin'
  /** The parts to place; default every part the plugin has. */
  only?: PluginPart[]
  /** Commands that build the plugin in a Docker image layer, from its directory unless `cwd` says otherwise. */
  build?: PluginBuild
} & (
  | {
      source: 'local'
      /** A host directory with a `.claude-plugin/plugin.json`. */
      path: string
    }
  | {
      source: 'git'
      /** As written: a URL, `github:owner/repo`, or a GitHub `/tree/<ref>/<path>` URL. */
      repo: string
      /** A branch, tag or commit SHA; unset is the remote's `HEAD`. */
      ref?: string
      /** The plugin's directory in the repository; default its root. */
      path?: string
    }
  | {
      source: 'npm'
      /** A pinned npm package spec. */
      spec: string
      /** The plugin's directory in the package; default its root. */
      path?: string
    }
  | {
      source: 'marketplace'
      /** The plugin's entry in the marketplace's `.claude-plugin/marketplace.json`. */
      name: string
      /** Where the marketplace is: a git repository (at `ref`) or an npm package. */
      marketplace: PluginMarketplace
    }
)

/** A Claude Code marketplace: the source that holds its `.claude-plugin/marketplace.json`. */
export type PluginMarketplace =
  | {
      source: 'git'
      /** As written: a URL or `github:owner/repo`. */
      repo: string
      /** A branch, tag or commit SHA; unset is the remote's `HEAD`. */
      ref?: string
    }
  | {
      source: 'npm'
      /** An npm package spec. */
      spec: string
    }

/**
 * Shell commands that build a plugin in a Docker image layer, on the cell's harness image, as root
 * and with no secrets: one, a list, or `{ run, cwd }`. They run from the plugin's directory, or from
 * `cwd`, relative to the source's root (`'.'` for the repository's or package's root).
 */
export type PluginBuild =
  | string
  | string[]
  | {
      /** The command, or the commands in order. */
      run: string | string[]
      /** Where they run, relative to the source's root; default the plugin's directory. */
      cwd?: string
    }

type PluginOptions = {
  /** The parts to place, e.g. `['skills', 'mcp']`; default every part the plugin has. */
  only?: readonly PluginPart[]
  /**
   * Commands that build the plugin in a Docker image layer, e.g. `'npm ci && npm run build'`, or
   * `{ run, cwd: '.' }` to run them from the source's root. Only the plugin's directory is placed.
   */
  build?: string | readonly string[] | { run: string | readonly string[]; cwd?: string }
}

export type PluginHelper = {
  /** A directory with a `.claude-plugin/plugin.json`, relative to the calling file. */
  local(path: string | URL, options?: PluginOptions): PluginSource
  /** `https://…`, `git@…`, `github:owner/repo` or a GitHub `/tree/<ref>/<path>` URL. */
  git(repo: string, options?: PluginOptions & { ref?: string; path?: string }): PluginSource
  /** A pinned npm package spec; the plugin is at `path` inside it (default its root). */
  npm(spec: string, options?: PluginOptions & { path?: string }): PluginSource
  /**
   * `'name@source'`: the entry `name` in a Claude Code marketplace, at a git repository (a URL or
   * `github:owner/repo`, at `ref`) or an npm package (`npm:<spec>`).
   */
  marketplace(entry: string, options?: PluginOptions & { ref?: string }): PluginSource
}

/** One environment in an `extend` chain. */
export type EnvironmentLayer = {
  /** The name passed to `defineEnvironment` or `extend`. */
  name: string
  /** The spec as that layer wrote it, before merging. */
  spec: EnvironmentSpec
}

/**
 * What an eval runs in: the sandbox, skills, MCP servers, files, rules, variables, secrets and
 * setup. Plain data (`layers` root first), plus non-enumerable `extend`.
 */
export type Environment = {
  readonly kind: 'environment'
  /** The name it was defined or extended under, which names its cells. */
  readonly name: string
  /** Its `extend` chain, root first. */
  readonly layers: readonly EnvironmentLayer[]
  /** Its layers' `traits`, merged by key with the child's winning; `{}` when none. */
  readonly traits: Traits
  /**
   * A child environment layered on this one; wherever it sets a key this one has, it wins.
   * `sandbox` is replaced entirely when the child sets one; when the child omits it, the
   * parent's sandbox is kept. This is how two `compare` environments share setup: `compare` itself
   * never layers.
   */
  extend(name: string, spec: EnvironmentInput): Environment
}

/** Typed helpers for environment specs, passed to `defineEnvironment` and `extend` callbacks. */
export type EnvironmentHelpers = {
  secret: SecretHelper
  skill: SkillHelper
  mcp: McpHelper
  plugin: PluginHelper
  /** A host file, relative to the file that calls it (or an absolute path or `URL`). */
  file: (path: string | URL) => HostFile
  /**
   * Every file in a host directory, as `files` entries: workspace-relative paths mapped to the
   * same sources `file()` returns, so spreading and overriding work. Walked when it's called.
   */
  directory: (path: string | URL, options?: DirectoryOptions) => Record<string, HostFile>
  /** A git repository for `workspace`: a URL, `github:owner/repo`, or a local path. */
  git: GitHelper
}

export type SecretHelper = {
  /** The host variable of the same name as the key it's set under. */
  (options?: SecretOptions): Secret
  /** A host variable by name, usable in `env`, MCP headers, and provider credentials. */
  fromEnv(host: string): SecretRef
  fromEnv(host: string, options?: SecretOptions): Secret
  template(template: string): SecretTemplate
  /** The hosts well-known APIs take their keys on, for `hosts`. */
  hosts: {
    readonly gemini: readonly string[]
    readonly openai: readonly string[]
    readonly anthropic: readonly string[]
    readonly github: readonly string[]
  }
}

type SkillCommon = { placement?: SkillPlacement }
type SkillDirOptions = SkillCommon & {
  only?: string[]
  /**
   * Paths in each skill directory to leave out of the sandbox, gitignore-style: `*` matches within
   * a name, a leading or inner `/` anchors to the skill root, a trailing `/` matches directories
   * only, and anything else matches a name at any depth. Replaces `DEFAULT_SKILL_EXCLUDE`
   * (`/evals/`, `.history/`, `*.eval.ts`); spread it to add to it. `.git` is always left out.
   */
  exclude?: readonly string[]
}
export type SkillHelper = {
  /** A directory with a `SKILL.md`, or a directory of them, relative to the calling file. */
  local(path: string | URL, options?: SkillDirOptions): SkillSource
  /** `https://…`, `git@…`, `github:owner/repo` or a GitHub `/tree/<ref>/<path>` URL. */
  git(repo: string, options?: SkillDirOptions & { ref?: string; path?: string }): SkillSource
  /** A skills.sh id, `owner/repo@skill`; `version` is a git ref. */
  registry(id: string, options?: SkillCommon & { version?: string }): SkillSource
  /** A pinned npm package spec; skills are read from `path` inside it (default `skills`). */
  npm(spec: string, options?: SkillDirOptions & { path?: string }): SkillSource
  inline(
    skill: { name: string; description: string; content: string; files?: Record<string, string> },
    options?: SkillCommon,
  ): SkillSource
}

export type McpHelper = {
  stdio(command: string, args?: string[], options?: { env?: EnvVars }): McpServer
  http(
    url: string,
    options?: { headers?: Record<string, string | Secret | SecretTemplate> },
  ): McpServer
  sse(
    url: string,
    options?: { headers?: Record<string, string | Secret | SecretTemplate> },
  ): McpServer
}

/** A spec, or a callback that gets the typed helpers and returns one (synchronously). */
export type EnvironmentInput = EnvironmentSpec | ((helpers: EnvironmentHelpers) => EnvironmentSpec)

/**
 * An edit of the inherited agent list, as data: `add` appends agents, `only` keeps the
 * inherited ones with these ids, in their order.
 */
export type AgentEdit = { add: Agent | Agent[] } | { only: string | string[] }

/** One value, a list (each is its own cell), or an edit of the inherited list, as data. */
export type AgentsData = Agent | Agent[] | AgentEdit

/** `AgentsData`, or a function that edits the inherited list (TypeScript only). */
export type AgentsOption = AgentsData | ((inherited: Agent[]) => Agent | Agent[])

/**
 * An edit of the inherited environment list: `add` appends environments, `only` keeps the
 * inherited ones with these names, in their order.
 */
export type EnvironmentEdit<E = Environment> = { add: E | E[] } | { only: string | string[] }

/** One environment, a list (each is its own cell), or an edit of the inherited list, as data. */
export type EnvironmentListData<E = EnvironmentData> = E | E[] | EnvironmentEdit<E>

/** `EnvironmentListData`, or a function that edits the inherited list (TypeScript only). */
export type EnvironmentOption =
  | EnvironmentListData<Environment>
  | ((inherited: Environment[]) => Environment | Environment[])

/**
 * The baseline and each variant run as their own environments, with the same prompt and graders.
 * `compare` does not layer them. Share setup first with `environment.extend()`.
 * `false` is not a value here: a suite turns compare off with `compare: false`.
 */
export type CompareOptions<E = Environment> = {
  /**
   * The environment each variant is measured against. Not layered under the variants, and it
   * replaces any `environment` the eval inherits.
   */
  baseline: E
  /** Other environments, each planned and run as itself. */
  variants: E[]
  /** Agents (ids or descriptors) to compare on; the others run the baseline only. */
  agents?: Array<string | Agent>
}

/** A freeform eval-level question (valid on any eval): a plain string or `{ question, model? }`. */
export type NonCompareQuestion =
  | string
  | {
      question: string
      /** Forbidden without `compare`: `pairwise: true` requires a `compare` eval. */
      pairwise?: never
      /** `'provider/model'` that answers it, over `explain.model` and `judge.model`. */
      model?: string
    }

/**
 * An eval-level question answered once after all trials finish, using read-only tools over the
 * eval's results. Never gates or changes pass/fail. Plain strings and `{ question, model? }` run
 * on any eval; `{ question, pairwise: true, model? }` runs blinded order-swapped comparisons
 * across matched pairs and requires `compare`.
 */
export type Question =
  | string
  | {
      question: string
      /** Run blinded order-swapped A/B + B/A comparisons across matched pairs. Requires `compare`. */
      pairwise?: true
      /** `'provider/model'` that answers it, over `explain.model` and `judge.model`. */
      model?: string
    }

/** A question as planned for an eval. */
export type PlannedQuestion = {
  /** Its 1-based position in the eval's `questions` list (`<eval>/questions/<n>.json`). */
  n: number
  question: string
  /** Set on a blinded pairwise comparison question. */
  pairwise?: true
  /** Effective `'provider/model'` (or `'fake'`) that answers it; unset when skipped. */
  model?: string
  /** Set when a suite disables comparisons (`suite.compare: false`) and drops a pairwise question. */
  skipped?: string
}

/** An option a suite can narrow, and `pin` can protect. */
export type PinnableKey = 'agents' | 'trials' | 'compare'

/** A gate valid on any eval (with or without `compare`). */
export type NonCompareGate =
  | { kind: 'all-pass' }
  | { kind: 'any-pass' }
  | {
      kind: 'pass-rate'
      /** Minimum pass rate (`pass / counted`), from 0 to 1. */
      rate: number
    }

/** A lift gate, valid only on `compare` evals. */
export type LiftGate = {
  kind: 'min-lift'
  /**
   * Minimum lift in points (from 0 to 1) the 95% Newcombe-Wilson CI lower bound must reach:
   * `low > 0` when `0`, `low >= min` when `> 0`.
   */
  min: number
}

/** One CI pass/fail gate: `allPass()`, `anyPass()`, `passRate(rate)` or `minLift(min)`. */
export type Gate = NonCompareGate | LiftGate

/** One gate, a list of gates (all must pass), or `false` for report-only. */
export type GateOption = Gate | Gate[] | false

/** One non-compare gate, a list of them, or `false` for report-only. */
export type NonCompareGateOption = NonCompareGate | NonCompareGate[] | false

/** Where a resolved gate came from. */
export type GateSource = 'eval' | 'suite'

/** A gate after combining eval and suite gates, with its provenance. */
export type ResolvedGate = Gate & {
  /** Whether the eval (or config) or the active suite contributed this gate. */
  source: GateSource
}

/** One resolved gate evaluated against an eval's results. */
export type GateResult = ResolvedGate & {
  /** Whether this gate passed, failed, or could not be evaluated (`skipped`). */
  outcome: 'pass' | 'fail' | 'skipped'
  /** The measured value (pass rate or lift CI lower bound) when applicable. */
  actual?: number | null
}

/** A compare object: `baseline` and `variants`. Same as `CompareOptions`. */
export type CompareSpec<E = Environment> = CompareOptions<E>

type OddDigit = '1' | '3' | '5' | '7' | '9'

/**
 * `N` when it's an odd whole number of 3 or more, else a sentence the compiler shows as the type
 * it expected. A `number` that isn't a literal stays `number`: only planning can check it.
 */
export type OddAtLeast3<N extends number> = number extends N
  ? N
  : `${N}` extends `-${string}` | `${string}.${string}` | `${string}e${string}` | '1'
    ? 'an odd whole number of 3 or more, e.g. 3 or 5'
    : `${N}` extends `${string}${OddDigit}`
      ? N
      : 'an odd whole number of 3 or more, e.g. 3 or 5'

/**
 * Trials per cell: a fixed count, or `{ bestOf }`, an odd number of 3 or more, which stops a
 * cell once one side (pass or fail) has a majority: `{ bestOf: 5 }` runs 3 to 5 trials.
 */
export type Trials<N extends number = number> = number | { bestOf: OddAtLeast3<N> }

/** Options other than `environment`, `compare` and `gate`, which couple together. */
type EvalOptionFields<N extends number = number> = {
  /** Which agents run the eval; each is its own cell. */
  agents?: AgentsOption
  /**
   * The default machine when the resolved environment omits `sandbox`. Cascades like `agents`.
   * Not an environment: it does not invent skills, files or a name.
   */
  sandbox?: DeclaredSandbox
  /**
   * Trials per cell: a number, or `{ bestOf: n }` (odd, 3 or more), which stops each cell once
   * a majority of its `n` trials agree; not on a compared eval.
   * Unset at every level, a compare with variants runs 4 a side, the fewest whose lift can reach
   * a verdict, and anything else runs once, a case of an eval with `cases` included.
   */
  trials?: Trials<N>
  /**
   * Per-trial score threshold from 0 to 1 (default `1`): a trial passes when `score >= minScore`.
   * Shared by `trial.outcome`, `metrics` and every gate.
   */
  minScore?: number
  /** Services `c.service` may start, each in its own container beside the sandbox. */
  services?: Service[]
  /** Variables and secrets for the sandbox, merged by name down the cascade. */
  env?: EnvVars
  /**
   * Where the sandbox may connect. Replaces the inherited policy, per phase: config, the
   * environment, then groups and the eval.
   */
  egress?: Egress
  /** Defaults for judge graders, merged field by field down the cascade. */
  judge?: JudgeOptions
  /** Screenshot defaults for `c.capture()`. Shallow-merged; `viewport` and `model` replace the value. */
  capture?: CaptureOptions
  /** Per trial. */
  timeout?: Duration
  /**
   * When each trial's workspace is copied into its directory in `.reeval/runs`: `true` after
   * the graders, `'turns'` after each `c.send` too, `false` never. Default `true`.
   */
  snapshot?: SnapshotOption
  /** Labels for `--tag` and suites to select by; a group's are added to its evals'. */
  tags?: string[]
  /**
   * The eval's version, part of its fingerprint: bump it when a change the eval file doesn't show
   * (a helper, a fixture, data it reads) changes what it measures. A group's applies to the evals
   * inside it that set none.
   */
  revision?: Revision
  /** Keys a suite may not narrow for this group or eval. */
  pin?: PinnableKey[]
}

/** An eval's `revision`: a whole number or a non-empty string, compared exactly. */
export type Revision = number | string

/**
 * An eval's own source as hashes: its body and case data as declared, and its options and its
 * enclosing groups' in canonical form (`tags`, `revision` and `gate` aside).
 */
export type EvalSource = {
  /** sha256 of the body function's source text. */
  body: string
  /**
   * sha256 of the case's data as canonical JSON, with secrets in its strings masked as the record
   * masks them; set on each case of an eval with `cases`.
   */
  case?: string
  /** sha256 of the canonical options. */
  options: string
}

/**
 * `compare: false` is not an option here: a suite's `compare: false` strips variants.
 * A compare names every environment, so an inherited `environment` is not applied, and the same
 * object can't set both. `minLift()` in `gate` and `pairwise: true` in `questions` require `compare`.
 */
type EnvironmentOrCompare<E, Envs, NoCompareQ = NonCompareQuestion> =
  | {
      /**
       * What this group or eval runs in: one environment, or a list, each its own cell beside
       * each agent. `{ add }` and `{ only }` edit the inherited list.
       */
      environment?: Envs
      compare?: never
      /**
       * Eval-level CI pass/fail rule: `allPass()`, `anyPass()`, `passRate(rate)`, a list of them,
       * or `false` (or omitted) for report-only. `minLift()` requires `compare`.
       */
      gate?: NonCompareGateOption
      /**
       * Eval-level report-only questions answered once after all trials finish using read-only
       * tools. Never gates. `pairwise: true` requires `compare`. Replaces any inherited list.
       */
      questions?: NoCompareQ[]
    }
  | {
      /** Forbidden beside `compare`, whose `baseline` names what the eval runs in. */
      environment?: never
      /** Environments to run side by side; `baseline` is what each variant is measured against. */
      compare: CompareSpec<E>
      /**
       * Eval-level CI pass/fail rule: `allPass()`, `anyPass()`, `passRate(rate)`, `minLift(min)`,
       * a list of them, or `false` (or omitted) for report-only. Pass gates apply to variant cells
       * only; `minLift()` checks the 95% Newcombe-Wilson CI lower bound of lift vs baseline.
       */
      gate?: GateOption
      /**
       * Eval-level report-only questions answered once after all trials finish using read-only
       * tools. Never gates. Set `pairwise: true` for blinded order-swapped A/B comparisons across
       * matched pairs. Replaces any inherited list.
       */
      questions?: Question[]
    }

/** `N` is `trials.bestOf` as written, so an even or fractional literal is a type error. */
export type EvalOptions<N extends number = number> = EvalOptionFields<N> &
  EnvironmentOrCompare<Environment, EnvironmentOption>
export type GroupOptions<N extends number = number> = EvalOptions<N>

/** `defineEval`'s fields besides the task and the cases. */
type SpecFields<N extends number> = EvalOptionFields<N> &
  EnvironmentOrCompare<Environment, EnvironmentOption> & {
    /** Skips the eval, listed and counted as skipped: `true`, or why. */
    skip?: boolean | string
  }

/** What `defineEval` takes: the eval's options and its task, one trial's body. */
export type EvalSpec<N extends number = number> = SpecFields<N> & {
  /** The eval's body, run once per trial. */
  task: EvalFn
  /** What grades each trial once the task returns: `defineGrader` graders, each by its name. */
  graders?: GraderList
  /** Deterministic reference solutions and canaries (`defineOracle`), run only with `--oracle`. */
  oracles?: readonly Oracle<unknown>[]
}

/** What `defineEval` takes with `cases`: the task takes the trial and its case. */
export type CaseEvalSpec<T, N extends number = number> = SpecFields<N> &
  CaseOptions<T> & {
    /** The eval's body, run once per trial of each case. */
    task: CaseFn<T>
    /** What grades each trial once the task returns; each grader reads the trial's case. */
    graders?: GraderList<NoInfer<T>>
    /** Deterministic reference solutions and canaries (`defineOracle`), run only with `--oracle`. */
    oracles?: readonly Oracle<NoInfer<T>>[]
  }

/**
 * `EvalOptions` in their data forms, as JSON carries them: the agent as data, the judge's model
 * by name or a fake judge, and environments without `extend`. The same `environment` / compare
 * object split as `EvalOptions`.
 */
export type EvalOptionsData = Omit<EvalOptionFields, 'agents' | 'judge'> & {
  /** Which agents run the eval; each is its own cell. */
  agents?: AgentsData
  /** Defaults for judge graders, merged field by field down the cascade. */
  judge?: ConfigJudgeOptions
} & EnvironmentOrCompare<EnvironmentData, EnvironmentListData, NonCompareQuestion>

/** An `Environment` as data, as JSON carries it: without `extend`. */
export type EnvironmentData = Omit<Environment, 'extend' | 'traits'>

/** The config file is plain data sent to workers, so its judge model can't be an object. */
export type ConfigJudgeOptions = Omit<JudgeOptions, 'model'> & {
  /** `'provider/model'`, or a fake judge. */
  model?: string | FakeJudgeModel
}

/** A history folder committed with the evals: `local()` from `reeval/store/local`. */
export type LocalStoreDescriptor = {
  kind: 'local'
  /**
   * The folder, relative to the config's directory (default: `.history` in the directory the
   * evals live in).
   */
  dir?: string
}

/**
 * The host variables an `s3()` store reads. Each names a variable, never a value: credentials
 * come from the environment only.
 */
export type S3StoreEnv = {
  /** The access key id (default `AWS_ACCESS_KEY_ID`). */
  accessKeyId?: string
  /** The secret access key (default `AWS_SECRET_ACCESS_KEY`). */
  secretAccessKey?: string
  /** A session token for temporary credentials (default `AWS_SESSION_TOKEN`), when it's set. */
  sessionToken?: string
  /** The endpoint, when `endpoint` isn't set (default `AWS_ENDPOINT_URL_S3`, then `AWS_ENDPOINT_URL`). */
  endpoint?: string
  /** The bucket, when `bucket` isn't set. */
  bucket?: string
  /** The region, when `region` isn't set (default `AWS_REGION`, then `AWS_DEFAULT_REGION`). */
  region?: string
}

/**
 * An S3-compatible bucket, such as AWS S3, Cloudflare R2 or MinIO: `s3()` from `reeval/store/s3`.
 * reeval keeps a copy of it in `.reeval/store/` that every history command reads.
 */
export type S3StoreDescriptor = {
  kind: 's3'
  /** The bucket; `env.bucket` names a variable with it instead. */
  bucket?: string
  /**
   * The endpoint's origin, such as `https://<account>.r2.cloudflarestorage.com` or
   * `http://127.0.0.1:9000`; without it, `env.endpoint`'s variable, else AWS S3 in the region.
   */
  endpoint?: string
  /** The signing region (default: `env.region`'s variable, else `auto`). */
  region?: string
  /** A key prefix every object goes under, so several projects can share a bucket (default none). */
  prefix?: string
  /** Which host variables hold the credentials, and the bucket, endpoint or region when they aren't set here. */
  env?: S3StoreEnv
}

/** A history store as data, which `reeval.yaml` can name too. */
export type HistoryStoreDescriptor = LocalStoreDescriptor | S3StoreDescriptor

/** One version of a stored run: its id, and a value that changes whenever any of its files does. */
export type StoredRunVersion = { runId: string; version: string }

/** A run as a store holds it: the record, and every file beside it by its path under the run. */
export type StoredRun = {
  runId: string
  /** The record's bytes, `<runId>.json` in a history folder. */
  record: Uint8Array
  /** Its artifacts, summary, remarks and saved analyses, by posix path under the run. */
  files: Map<string, Uint8Array>
}

/**
 * A remote store, as `s3()` keeps runs: reeval hands it runs it has already masked and scanned for
 * secrets, and keeps a copy in `.reeval/store/` that every history command reads.
 */
export type HistoryStore = {
  /** Names the store in messages, e.g. `s3://my-runs/ci`. */
  readonly name: string
  /** Every run in the store. */
  listRuns(): Promise<StoredRunVersion[]>
  /** One run, with its version; null when the store doesn't have it. */
  readRun(runId: string): Promise<(StoredRun & { version: string }) | null>
  /**
   * Stores a run. Without `replaces` it only creates: `{ ok: false }` when the run is there,
   * having written none of its files, so the stored run's stay as they are. With it, it replaces the run only while its version is still `replaces`, else `{ ok: false }`.
   */
  writeRun(
    run: StoredRun,
    options: { replaces?: string },
  ): Promise<{ ok: true; version: string } | { ok: false }>
  /**
   * Adds or replaces one file beside a stored run: a saved analysis, the run's remarks, with
   * `history.debug` its debug data, under `debug/` (`debug/<eval>/<cell>/<n>/requests.ndjson`),
   * or its kept workspaces, under `workspaces/`, both before the record. A file on disk streams
   * up, never held whole. `readRun` needn't return either: they're read one at a time on demand.
   */
  addFile(
    runId: string,
    path: string,
    data: Uint8Array | { file: string; bytes: number },
  ): Promise<void>
  /**
   * One file `addFile` wrote, by the same path; null when the store doesn't have it. `reeval sync
   * --debug` reads a run's debug data back with it.
   */
  readFile(runId: string, path: string): Promise<Uint8Array | null>
  /**
   * `readFile`, streamed into `file` rather than read into memory; false when the store doesn't
   * have it. A kept workspace is read back with it.
   */
  saveFile(runId: string, path: string, file: string): Promise<boolean>
  /** Checks the store answers and is reeval's, without listing it: `reeval sync --push-only`. */
  check(): Promise<void>
}

export type HistoryConfig = {
  /**
   * Where recorded runs are kept: `local()` (the default, a folder committed with the evals) or
   * `s3()`.
   */
  store?: HistoryStoreDescriptor
  /**
   * Artifacts recorded next to each run: every trial's, failed trials' only (the default), or
   * none. The setup log and each `c.exec` log are a trial's artifacts too.
   */
  artifacts?: ArtifactLevel
  /**
   * Each trial's debug data uploaded with the run to a remote store: none (the default), its
   * gateway requests (`requests.ndjson`, which holds prompts and responses), or all of it
   * (`debug.log` and `trace.ndjson` too). Rescanned for secrets first; `local()` takes `'none'` only.
   */
  debug?: DebugUpload
  /**
   * Also write each recorded run as one zip, `<runId>.zip` beside its record, holding the record
   * and every file recorded with it. Off by default; `local()` only.
   */
  archive?: boolean
  /**
   * Also write each recorded run's debug data, the whole of `.reeval/debug/<runId>/`, as
   * `.reeval/debug/<runId>.zip`. It stays there, never committed with the history, and
   * `debug.keep` and `reeval clean` remove it with the run's debug data. Off by default;
   * `local()` only.
   */
  debugArchive?: boolean
}

export type DebugUpload = 'none' | 'requests' | 'all'

/** `HistoryConfig` as data: the store is `local` or `s3`. */
export type HistoryConfigData = Omit<HistoryConfig, 'store'> & {
  /** Where recorded runs are kept: `{ kind: local }` (the default) or `{ kind: s3, … }`. */
  store?: HistoryStoreDescriptor
}

/** Run-level caps. `trials` is checked against the plan; `duration` while running. */
export type Budget = {
  /** The most trials the plan may have. */
  trials?: number
  /** How long the run may go on, from the first trial's start. */
  duration?: Duration
}

/** A suite's options: selection (`files`, `tags`, `evals`) and run sizing / gating. */
export type SuiteSpec = {
  /** Glob patterns of eval files to include (combined with `tags` and `evals`). */
  files?: string[]
  /** Tag filters (`'!slow'` excludes; combined with `files` and `evals`). */
  tags?: string[]
  /** Eval names, globs, or regular expressions to include (combined with `files` and `tags`). */
  evals?: Array<string | RegExp>
  /** Default trials per cell when an eval sets none. */
  trials?: Trials
  /** Hard ceiling on trials per cell (`min(resolved, maxTrials)`); `pin: ['trials']` skips it. */
  maxTrials?: number
  /** `false` strips variants from `compare` evals; `pin: ['compare']` skips it. */
  compare?: false
  /** Agent ids or descriptors to run this suite on; `pin: ['agents']` skips it. */
  agents?: Agent | Agent[] | string[]
  /** Merged over the config's `budget`. */
  budget?: Budget
  /** When this suite's runs are copied into the history folder. */
  record?: RecordMode
  /**
   * The history this suite records to and every history command reads with `--suite`: merged over
   * the config's `history` key by key, or `false` to disable recording/history for this suite.
   */
  history?: HistoryConfig | false
  /**
   * Graders of any kind (built-ins, `judge()`, `defineGrader()`) run on every eval in this suite:
   * merged additively by name over the config's graders and under each eval's own.
   */
  graders?: ReadonlyArray<Grader | BuiltinGraderData>
  /**
   * Eval-level CI gate override/addition: `false` disables all gates on selected evals; omitted
   * defers to each eval's own `gate`; set appends to each eval's `gate` (AND semantics).
   */
  gate?: GateOption
  /** Run oracles instead of agents: `true` for all oracles, or a list of oracle names. */
  oracle?: boolean | string[]
}

/** A named suite created by `defineSuite(name, spec)`. */
export type Suite = SuiteSpec & {
  readonly kind: 'suite'
  /** The suite's name, chosen with `--suite` / `-s`, `REEVAL_SUITE` or `defaultSuite`. */
  readonly name: string
}

/** The default suite when neither `--suite`, `--no-suite` nor `REEVAL_SUITE` is given. */
export type DefaultSuite = string | { ci?: string; local?: string; cloud?: string }

/** A canned explanation model for tests; see `fakeExplain()` in `reeval/judge`. */
export type FakeExplainModel = {
  kind: 'fake-explain'
  /** The model's structured answer, or a function of the digest it was given. */
  output?: unknown | ((digest: unknown) => unknown)
  /**
   * How it answers `pairwise: true` passes: a fixed pick, a function of the blinded pair, or
   * `{ error }` to fail every call. A pick may be `{ pick, reasoning? }`. Default `'tie'`.
   */
  vote?: FakePick | ((pair: FakePairInput) => FakePick | Promise<FakePick>) | { error: string }
  /**
   * How it answers freeform eval-level questions: a fixed answer, a function of the eval context
   * and query source, or `{ error }` to fail every call. Default `'fake answer'`.
   */
  answer?:
    | FakeAnswer
    | ((input: FakeQuestionInput) => FakeAnswer | Promise<FakeAnswer>)
    | { error: string }
}

/** A blinded label's pick: Candidate A, Candidate B, or tie. */
export type FakeVote = 'A' | 'B' | 'tie'

/** A fake pairwise pick, optionally with concise reasoning. */
export type FakePick = FakeVote | { pick: FakeVote; reasoning?: string }

/** A fake freeform question answer: plain text, or text with trial citations. */
export type FakeAnswer = string | { answer: string; citations?: QuestionCitation[] }

/** Input passed to a fake freeform question handler. */
export type FakeQuestionInput = {
  question: string
  context: EvalQuestionContext
  source: EvalQuerySource
}

/** Input passed to a fake blinded pairwise pass handler. */
export type FakePairInput = {
  question: string
  context: EvalQuestionContext
  a: { diff: string; files: string[] }
  b: { diff: string; files: string[] }
  source: EvalQuerySource
}

/** `reeval explain`: a language model (not an evaluation model) and what matters in this project. */
export type ExplainConfig = {
  /**
   * `'provider/model'`, e.g. `'google/gemini-3.8-flash'`. Unset, `reeval explain` and questions
   * fall back to the judge's when it's a language model.
   */
  model?: string | FakeExplainModel
  /** Added to the prompt, e.g. "Fewer tool calls count as a win. The skill under test is reeval-good." */
  instructions?: string
  /** The digest's cap; evidence is dropped, lowest priority first, to fit (default 20000). */
  maxInputTokens?: number
  /** The most tokens the model may answer with, reasoning included (default 32000). reeval has no prices, so tokens are the cap. */
  maxOutputTokens?: number
}

export type ReevalConfig = {
  /** Globs of eval files, relative to the config's directory; default every `.eval.ts` under `evals`. */
  include?: string[]
  /** The agents every eval runs on, unless the eval names its own; default Cursor. */
  agents?: Agent | Agent[]
  /**
   * The default machine when the resolved environment omits `sandbox`. Not an environment:
   * it does not invent skills, files or a name. Implicit `docker()` when nobody sets one.
   */
  sandbox?: DeclaredSandbox
  /**
   * What every eval runs in when it names no environment and has no compare: one, or a list (a
   * cell each).
   */
  environment?: Environment | Environment[]
  /**
   * Trials per cell: a number, or `{ bestOf: n }` (odd, 3 or more); unset, a compare with
   * variants runs 4 a side and anything else once.
   */
  trials?: Trials
  /** Per-trial score threshold from 0 to 1 (default `1`): a trial passes when `score >= minScore`. */
  minScore?: number
  /**
   * Default eval-level CI pass/fail rule when an eval sets none: `allPass()`, `anyPass()`,
   * `passRate(rate)`, `minLift(min)`, a list of them, or `false` (default, report-only).
   */
  gate?: GateOption
  /** Variables and secrets for the sandbox, merged by name down the cascade. */
  env?: EnvVars
  /** Where the sandbox may connect; default `'proxy'` in both phases. */
  egress?: Egress
  /** Defaults for judge graders, merged field by field down the cascade. */
  judge?: ConfigJudgeOptions
  /** Per trial; default `'15m'`. */
  timeout?: Duration
  /**
   * Graders of any kind (built-ins, `judge()`, `defineGrader()`) run on every eval, under each
   * suite's and eval's own: a later grader of the same name replaces an earlier one.
   */
  graders?: ReadonlyArray<Grader | BuiltinGraderData>
  /**
   * Screenshot defaults for `c.capture()`. `REEVAL_CAPTURE_BROWSER=0` refuses the host
   * binary when `c.capture()` runs; it does not change this object.
   */
  capture?: CaptureOptions
  /** The decision model `c.decide()` calls when the call names none. */
  decide?: DecideConfig
  /**
   * When each trial's workspace is copied into its directory in `.reeval/runs`: `true` after
   * the graders, `'turns'` after each `c.send` too, `false` never. Default `true`.
   */
  snapshot?: SnapshotOption
  /** How many trials run at once. `--concurrency` and `REEVAL_CONCURRENCY` override it. */
  concurrency?: number
  /** When runs are copied into the history folder: `reeval record` only, in CI, or on every run. */
  record?: RecordMode
  /**
   * Formats each trial with a trajectory is also written in as its run ends, beside its
   * trajectory: `'atif'` writes `atif.json`, a Harbor ATIF trajectory. `reeval export --format`
   * writes the same files for a run afterwards.
   */
  exports?: ExportFormat[]
  /** Where recorded runs are kept, and which trials keep their artifacts there. */
  history?: HistoryConfig
  /** Caps on a run; a suite's `budget` is merged over it. */
  budget?: Budget
  /** Named suites defined with `defineSuite(name, spec)`. */
  suites?: Suite[]
  /**
   * The suite when neither `--suite`, `--no-suite` nor `REEVAL_SUITE` names one: a suite name,
   * or `{ local?, ci?, cloud? }` by environment.
   */
  defaultSuite?: DefaultSuite
  /** `unbrokered: 'error'` refuses Docker secrets without `hosts`, and credential-like MCP headers and `env` values written as plain strings, instead of warning (default `'warn'`). */
  secrets?: { unbrokered?: 'warn' | 'error' }
  /**
   * Local debug data in `.reeval/debug`: how many runs to keep (default 20), and how many MB of raw
   * trace each trial buffers for trace.ndjson (default 8; the oldest entries go first).
   */
  debug?: { keep?: number; traceBufferMb?: number }
  /** `reeval explain`, and questions without a model of their own. */
  explain?: ExplainConfig
  /**
   * The gateways model calls may go through, in the order you prefer them: each harness takes
   * the first that can serve it. `direct()`, each provider's own key, ends the list unless it's listed
   * in another place or turned off with `direct({ enabled: false })`. Default `[direct()]`.
   */
  gateway?: GatewayDescriptor[]
  /**
   * `reeval run` runs in the cloud at `REEVAL_CLOUD_URL` instead of this machine.
   * `--cloud` and `--local` override it. Default `false`.
   */
  cloud?: boolean
  /**
   * The machines every trial's sandbox runs on: `boat()` or `daytona()`, a container of the
   * sandbox's image on each. This machine when unset.
   */
  provider?: ProviderDescriptor
}

/** `'provider/model'` (e.g. `'typesafe-ai/jev'`), or an AI SDK decision model object. */
export type DecideModel = Experimental_DecisionModel

/** `c.decide()`'s config: the model a call that names none asks, and how long one may take. */
export type DecideConfig = {
  /**
   * The decision model's `'provider/model'`, e.g. `'typesafe-ai/jev'`, which resolves through the
   * config's `gateway` list as `<provider>.decisionModel(<id>)`. Unset, `c.decide()` asks
   * `explain.model`. An AI SDK decision model object goes on the call.
   */
  model?: string
  /** How long one call may take, its AI SDK retries included. Unset, no limit but the eval's. */
  timeout?: Duration
}

/** `fakeJudge()` as data: the score every call gets. */
export type FakeJudgeData = {
  kind: 'fake-judge'
  /** The score (0–1) every call gets. */
  score: number
}

/** `ConfigJudgeOptions` as data: the model by name, or a fake judge with a fixed score. */
export type ConfigJudgeData = Omit<ConfigJudgeOptions, 'model'> & {
  /** `'provider/model'`, or a fake judge. */
  model?: string | FakeJudgeData
}

/** `fakeExplain()` as data: canned answers, without the functions of the digest or pair. */
export type FakeExplainData = {
  kind: 'fake-explain'
  /** The model's structured answer. */
  output?: unknown
  /** How it answers pairwise questions: a fixed pick, or `{ error }` to fail every call. */
  vote?: FakePick | { error: string }
  /** How it answers questions asked of each trial: a fixed answer, or `{ error }` to fail every call. */
  answer?: FakeAnswer | { error: string }
}

/** `ExplainConfig` as data: the model by name, or a fake explain model. */
export type ExplainConfigData = Omit<ExplainConfig, 'model'> & {
  /**
   * `'provider/model'`, e.g. `'google/gemini-3.8-flash'`. Unset, `reeval explain` and questions
   * fall back to the judge's when it's a language model.
   */
  model?: string | FakeExplainData
}

/** `Suite` as plain data, as `reeval.yaml` carries it. */
export type SuiteData = Omit<Suite, 'evals' | 'graders' | 'history'> & {
  /** Eval names or globs to include (combined with `files` and `tags`). */
  evals?: string[]
  /** `reeval/graders`' built-ins as data, merged by name over the config's. */
  graders?: BuiltinGraderData[]
  /** The history this suite records to, or `false` to disable history. */
  history?: HistoryConfigData | false
}

/**
 * `ReevalConfig` in its data forms, as `reeval.yaml` or another language carries it: the
 * environment without `extend`, judge and explain models by name or as fakes with fixed answers,
 * and suites the same way. AI SDK model objects and fake score functions are TypeScript only.
 */
export type ReevalConfigData = Omit<
  ReevalConfig,
  'environment' | 'judge' | 'suites' | 'explain' | 'gateway' | 'history' | 'graders'
> & {
  /** `reeval/graders`' built-ins as data, which every eval grades with under its own. */
  graders?: BuiltinGraderData[]
  /** Where recorded runs are kept, and which trials keep their artifacts there. */
  history?: HistoryConfigData
  /**
   * What every eval runs in when it names no environment and has no compare: one, or a list (a
   * cell each).
   */
  environment?: EnvironmentData | EnvironmentData[]
  /** Defaults for judge graders, merged field by field down the cascade. */
  judge?: ConfigJudgeData
  /** Named suites defined with `defineSuite(name, spec)`. */
  suites?: SuiteData[]
  /** `reeval explain`, and questions without a model of their own. */
  explain?: ExplainConfigData
  /**
   * The gateways model calls may go through, in the order you prefer them: each harness takes
   * the first that can serve it. `direct`, each provider's own key, ends the list unless it's listed
   * in another place or turned off with `{ direct: { enabled: false } }`. Default `[direct]`.
   */
  gateway?: GatewayEntryData[]
}

/** What a `defineConfig` callback gets: the environment helpers plus the run's context. */
export type ConfigHelpers = EnvironmentHelpers & {
  /** True when `CI` is set and isn't `false`. */
  ci: boolean
  /** The `reeval` command that's running, e.g. `run`. */
  command: string
  /** `process.env`. */
  hostEnv: NodeJS.ProcessEnv
  /** The suite named by `--suite` or `REEVAL_SUITE` (not `defaultSuite`), else undefined. */
  suite: string | undefined
}

/** A suite's `evals` filter in IPC-serializable form (`RegExp` serialized as `{ regexp, flags }`). */
export type SerializedEvalMatcher = string | { regexp: string; flags: string }

/** A suite as the run uses it, with why it was chosen. */
export type ResolvedSuite = {
  name: string
  /** `--suite`, `REEVAL_SUITE`, `auto: CI is set` or `default`. */
  reason: string
  files?: string[]
  tags: string[]
  evals?: SerializedEvalMatcher[]
  trials?: Trials
  maxTrials?: number
  compare?: false
  /** Agent descriptors (replacing defaults) or agent id allowlist. */
  agents?: { kind: 'descriptors'; agents: Agent[] } | { kind: 'ids'; ids: string[] }
  budget: Budget
  record?: RecordMode
  /** `false` disables history for this suite; `ResolvedHistory` overrides config's; undefined inherits. */
  history?: ResolvedHistory | false
  /** Plain-data built-in graders from this suite; runtime TS graders load via `RunContext.configPath`. */
  graders?: BuiltinGraderData[]
  /** Planned grader metadata for `--dry-run` / remote runners (includes runtime TS graders). */
  plannedGraders?: PlannedGrader[]
  /** Whether this suite defines runtime TS graders that forked workers must load from `configPath`. */
  hasRuntimeGraders?: boolean
  gate?: GateOption
  /** Run oracles instead of agents: `true` for all oracles, or a list of oracle names. */
  oracle?: true | string[]
}

/** Where a resolved history's runs are kept. */
export type ResolvedStore = { kind: 'local' } | { kind: 's3'; descriptor: S3StoreDescriptor }

export type ResolvedHistory = {
  /**
   * The folder every history command reads: the history folder for `local()`, else the store's
   * copy in `.reeval/store/<id>/history`.
   */
  dir: string
  artifacts: ArtifactLevel
  debug: DebugUpload
  /** Write each recorded run's `<runId>.zip` too (`history.archive`). */
  archive: boolean
  /** Write each recorded run's `.reeval/debug/<runId>.zip` too (`history.debugArchive`). */
  debugArchive: boolean
  /**
   * Which recorded runs the history commands list: a remote store holds every branch's, so it
   * lists those whose commit HEAD reaches unless `--all-branches` asks for all. `local()` has none.
   */
  scope?: 'reachable' | 'all'
  store: ResolvedStore & {
    /** The store in messages: `local` or `s3://<bucket>/<prefix>`. */
    name: string
  }
}

export type ResolvedConfig = {
  root: string
  /** The config file as typed from the current directory, or `reeval.config.ts` without one. */
  file: string
  /** Absolute path to the loaded TS/JS config file when present, for workers loading runtime graders. */
  configPath?: string
  /** The keys the config sets, for `reeval report`'s config shape. */
  optionKeys?: string[]
  include: string[]
  agents: Agent[]
  /**
   * The default machine when the resolved environment omits `sandbox`. `defineConfig({ sandbox })`
   * sets it; groups and evals cascade over it. Implicit `docker()` when nobody sets one.
   */
  sandbox: SandboxDescriptor
  /** Empty when the config names none. */
  environment: Environment[]
  /** Unset leaves each eval its default: 4 for a compare with variants, otherwise 1. */
  trials: Trials | undefined
  /** Per-trial score threshold (default `1`). */
  minScore?: number
  /** Default eval-level CI gate when an eval sets none; unset means report-only. */
  gate?: GateOption
  env: EnvVars
  egress?: Egress
  judge: ConfigJudgeOptions
  timeoutMs: number
  capture: CaptureOptions
  decide: { model?: string; timeoutMs?: number }
  snapshot: ResolvedSnapshot
  /** Plain-data built-in graders from the config; runtime TS graders load via `configPath`. */
  graders?: BuiltinGraderData[]
  /** Planned grader metadata for `--dry-run` / remote runners (includes runtime TS graders). */
  plannedGraders?: PlannedGrader[]
  /** Whether the config defines runtime TS graders that forked workers must load from `configPath`. */
  hasRuntimeGraders?: boolean
  /** The config's own `concurrency`; see `resolveConcurrency` for the run's. */
  concurrency: number | undefined
  record: RecordMode
  exports: ExportFormat[]
  history: ResolvedHistory
  /**
   * Each suite's `history` resolved over the config's (`false` disables history), for suites that
   * set one.
   */
  suiteHistory: Record<string, ResolvedHistory | false>
  budget: Budget
  suites: Record<string, Omit<ResolvedSuite, 'reason'>>
  defaultSuite: { ci?: string; local?: string; cloud?: string }
  secrets: { unbrokered: 'warn' | 'error' }
  debug: { keep: number; traceBufferBytes: number }
  explain: ExplainConfig & {
    maxInputTokens: number
    maxOutputTokens: number
  }
  /**
   * The `gateway` list, in preference order, with `direct()` at the end unless it's listed
   * elsewhere or turned off; `[direct()]` when the config sets none.
   */
  gateway: GatewayDescriptor[]
  /** Whether the config sets `gateway`, so the plan shows where each cell resolved. */
  gatewaySet: boolean
  cloud: boolean
  /** The machines every trial's sandbox runs on; this machine when unset. */
  provider?: ProviderDescriptor
}

export type Outcome = 'pass' | 'fail' | 'infra_error' | 'skipped'
export type ErrorKind = 'assertion' | 'timeout' | 'aborted' | 'infra' | 'judge'

/**
 * The sandbox a trial needed that couldn't be prepared before the run, on each trial that
 * needed it: its provider's stage (Docker's `image`, `from`, `dockerfile`, `harness` or
 * `install`, or `workspace` for a git workspace, whose `ref` is `repo#ref:path`), what was being
 * made, the class (`config`, `transient` after the retries, or `resource`), a named cause
 * (`enospc`, `oom`), the build log, and the levels that set it.
 */
export type PrepareFailureRecord = {
  class: 'config' | 'transient' | 'resource'
  stage: string
  ref: string | null
  cause: 'enospc' | 'oom' | null
  log: string | null
  setBy: string[]
}

/**
 * The sandbox ran out of a resource during the trial: `oom` is the kernel killing `kills`
 * processes at its memory limit. The trial is then an infra error, whatever its checks said.
 */
export type ResourceFailureRecord = { cause: 'oom'; kills: number }

/**
 * Why a trial failed; `prepare` when its sandbox couldn't be prepared, `resource` when it ran
 * out of one, `provider` when the model provider stopped a turn.
 */
export type TrialError = {
  kind: ErrorKind
  message: string
  prepare?: PrepareFailureRecord
  resource?: ResourceFailureRecord
  provider?: ProviderStopRecord
  /**
   * Set when an unhandled mid-turn error was reclassified as infra: the turn index and whether
   * it looked like a config refusal or a transport failure.
   */
  turn?: { index: number; kind: 'transport' | 'config' }
}

/**
 * What the eval's task threw that failed the trial: an `EvalError`, or any other error. Not a
 * timeout, a cancel or an infra error.
 */
export type TrialFailure = {
  kind: 'task'
  /** The `EvalError`'s reason, or the error's message: one line, cut at 200 characters, masked. */
  reason: string
  /** The `EvalError`'s `meta`, masked like observations; absent without one. */
  meta?: { [key: string]: JSONValue }
  /** The class of an error that isn't an `EvalError`, such as `TypeError`; absent for an `EvalError`. */
  name?: string
  /** How many turns the trial had sent when the task threw: 0 before the first. */
  turn: number
  /** The error's stack, masked, its paths relative to the project; absent when it had none. */
  stack?: string
}

export type TurnRecord = Pick<
  Turn,
  | 'prompt'
  | 'text'
  | 'status'
  | 'trajectory'
  | 'startedAt'
  | 'durationMs'
  | 'usage'
  | 'model'
  | 'unreported'
> & {
  raw?: unknown[]
  /** Each stdio MCP server start during the turn; see the run record's `turns[].mcpStartup`. */
  mcpStartup?: McpStartup[]
  /** See the run record's `turns[].reasoningMs`. */
  reasoningMs?: number | null
  /** See the run record's `turns[].timeSplit`. */
  timeSplit?: TimeSplit
  /** What the harness said the turn cost; reeval's estimate is added when the run is recorded. */
  cost?: CostUsd
  /** See the run record's `turns[].agentUsage`. */
  agentUsage?: TokenUsage | null
  /** See the run record's `turns[].subagentUsage`. */
  subagentUsage?: SubagentUsage
  /** The subagents the turn spawned, which the record lists in `subagents`. */
  subagents?: SubagentRun[]
}

/**
 * One start of a stdio MCP server during a turn (`turns[].mcpStartup`, in start order), timed by
 * reeval's MCP timer, which every stdio server runs through. An agent CLI that starts one process
 * per turn starts its servers on every turn; a CLI that keeps a session starts them on the first
 * turn only. A server that doesn't answer within 60s fails the trial as an infra
 * error naming it; one whose client closes it first doesn't. `mcpStartup` is absent when the
 * environment has no stdio MCP server, or the sandbox has no `node` to run the timer.
 */
export type McpStartup = {
  /** The server's name in the environment's `mcp`. */
  server: string
  /**
   * Milliseconds from spawning the server to its answer to the client's `initialize`; null when it
   * never answered (it exited first, timed out, or its client closed it first).
   */
  ms: number | null
}

/** The duration of each evaluation phase, in ms. `agentMs` is the harness turns; `diffMs` reading changes. */
export type PhaseTimings = {
  setupMs: number
  agentMs: number
  diffMs: number
  checksMs: number
  judgeMs: number
}

export type CellRole = 'baseline' | 'variant'

/**
 * A cell of an evaluation combines a harness, an environment (`-` when none is set), and that
 * environment's sandbox id. With `compare`, the baseline is `compare.baseline` and each variant is
 * that environment on its own, including its sandbox.
 */
export type Cell = {
  /** The harness id, the environment name, and the sandbox id, joined with `/`. */
  key: string
  /**
   * The harness id: `id` when set, otherwise `<kind>:<model>` (`<kind>` alone without a model),
   * with `[effort=<value>]` appended whenever `effort` is set, then a tag for each shared option
   * set (`[tools=<names>]`, `[commands=<hash>]`, …).
   */
  harness: string
  /** The environment's own name, also on a variant cell (`with-skill`, with no prefix). */
  environment: string
  /**
   * The sandbox id is `id` when set, or `fake` for the fake sandbox. A Docker sandbox starts with
   * the engine (`docker` by default). It adds `:` and the sanitized final component of `image` or
   * `from`, or for `dockerfile` the sanitized filename (the parent directory name when that
   * filename is `Dockerfile` and a parent is present). Non-empty `install` steps append `+` and an
   * eight-character hash.
   */
  sandbox: string
  /**
   * `variant` on a compare's variant cell, else `baseline`: the compare's baseline, or any cell of
   * an eval without `compare`, each environment of an `environments` grid included. A variant's
   * lift is against the `baseline` cell on its harness and sandbox.
   */
  role: CellRole
  /** The variant's name, for variant cells. */
  variant?: string
  /** The environment's merged traits; unset when it has none. Not part of the key. */
  traits?: Traits
}

/** A plugin as a trial placed it. */
export type PluginRecord = {
  /** The manifest's `name`. */
  name: string
  /** Where it came from, e.g. `local:plugins/review`, `github:acme/agent-plugins#v1:plugins/review` or `npm:@acme/review@1.2.0`; for a marketplace entry, the entry's own source. */
  source: string
  /**
   * The marketplace it was listed in, with its `marketplace.json` name, its source as written
   * (`github:acme/agent-plugins#v3`, `npm:@acme/plugins@2.0.0`) and the commit a git one resolved
   * to (null for npm); null when the plugin was named directly.
   */
  marketplace: { name: string; source: string; commit: string | null } | null
  /** The commit a git source resolved to (the marketplace's, for an entry inside it); null for a local or npm one. */
  commit: string | null
  /** The hash of the files placed. */
  sha256: string
  /** The tag of the image layer its build ran in (`reeval-plugin:…`); null without a build. */
  build: string | null
  /** What it placed: skill, agent, command and MCP server names, hook events, and whether it had rules. */
  parts: {
    skills: string[]
    agents: string[]
    commands: string[]
    hooks: string[]
    mcp: string[]
    rules: boolean
  }
}

/** An environment as it was applied, without secret values. */
export type EnvironmentRecord = {
  name: string
  /** Report label from the environment spec; unset when none was given (reports use `name`). */
  label?: string
  /** Report description from the environment spec; unset when none was given. */
  description?: string
  /** The previous `extend` layer's name, else null. */
  parent: string | null
  /** Keys a later layer replaced, for example `env.KEY`, `skills.typescript`, `mcp.docs`, or `rules`. */
  overrides: string[]
  /** Covers every field but the rules file's path; secret names are included; values never are. The image is the sandbox's. */
  digest: string
  setup: string[]
  skills: Array<{
    name: string
    source: string
    commit: string | null
    sha256: string
    placement: SkillPlacement
    /** Paths left out of the sandbox by `exclude` (directories end in `/`); `.git` isn't listed. */
    excluded: string[]
    /** The plugin the skill came with; unset for a skill from `skills`. */
    plugin?: string
  }>
  /** The names of the MCP servers the agent was given. */
  mcp: string[]
  /** The plugins placed, each with what it placed; in the digest. Unset when there are none. */
  plugins?: PluginRecord[]
  files: Array<{ path: string; sha256: string }>
  vars: string[]
  /**
   * Every secret, by the variable it's set as in the sandbox; an MCP header's (`secret.fromEnv`,
   * `secret.template`, a plugin's `${VAR}`) by each host variable it reads.
   */
  secrets: string[]
  /**
   * Secrets the sandbox only had placeholders for, swapped in by the egress gateway, named as in
   * `secrets`. A variable it also got as its real value somewhere (an `http://` header, an env
   * secret without `hosts`) isn't listed.
   */
  brokered: string[]
  /** Optional secrets whose host variable was unset, so they weren't injected. */
  unset: string[]
  /**
   * The policy the trial's agent phase ran under (the harness's start, its turns and the checks),
   * from the options and the environment; in the digest unless `proxy`.
   */
  egress: EgressPolicy
  /**
   * The policy the setup phase (files and setup steps) ran under, when it wasn't the agent's; in
   * the digest when set.
   */
  setupEgress?: EgressPolicy
  /**
   * This records the Git repository the workspace started as: the repo as written (a local one
   * relative to the project root), the ref and path asked for (null when unset), the commit the
   * ref resolved to, and the hash of the tree that was copied in, which is in the digest.
   */
  workspace?: {
    source: string
    ref: string | null
    path: string | null
    commit: string
    tree: string
    /** `init: true`: the workspace had a `.git` with one commit of the tree. */
    init?: boolean
  }
}

/**
 * A trial's network traffic. `allowed` is every host a restricted policy let through, its own
 * and the automatic ones; null under `proxy` and `allow-all`. `recorded` is false when the sandbox
 * can't see the traffic, and then `contacted`, `blocked` and `unresolved` are empty. Bytes are
 * counted between the sandbox and the egress gateway, TLS included. `expectedBlocked` are refused
 * hosts the harness always tries (its CLI's telemetry, say), kept out of `blocked`, so `blocked`
 * contains only unexpected refusals. A request that carries the harness's brokered key off the
 * endpoints reeval brokers it for is refused on a host the policy let through: it's in `blocked`
 * once per method and path, its `reason` names them, and `connections` counts its requests. Past
 * the first 20 pairs, the rest share one entry per host. With a setup policy of its own, every
 * entry names the `phase` it happened in.
 */
export type EgressRecord = {
  /** The agent phase's policy: the harness's start, its turns and the checks. */
  policy: EgressPolicy
  allowed: string[] | null
  /**
   * The setup phase's policy (files and setup steps) and the hosts it allowed, when it wasn't the
   * agent's.
   */
  setup?: { policy: EgressPolicy; allowed: string[] | null }
  recorded: boolean
  /**
   * True when traffic could leave around the gateway (`allow-all` in a container that kept its
   * network): `contacted` lists only what went through the gateway, and anything that ignored the
   * proxy (raw TCP and UDP, SSH, database drivers) went out unrecorded. Unset otherwise.
   */
  partial?: true
  contacted: Array<{
    host: string
    port: number
    connections: number
    sent: number
    received: number
    /** With a setup policy of its own: the phase the connections were made in. */
    phase?: 'setup' | 'agent'
  }>
  /**
   * Hosts the policy refused, and requests that carry the harness's brokered key off the endpoints
   * reeval brokers it for (one entry per method and path), each with why. A name that didn't
   * resolve is in `unresolved` instead. A tunnel setup opened to a host the agent's policy refuses
   * is closed as the agent phase starts, and is here with `closed: true`.
   */
  blocked: Array<{
    host: string
    port: number
    connections: number
    reason: string
    phase?: 'setup' | 'agent'
    closed?: true
  }>
  expectedBlocked: Array<{
    host: string
    port: number
    connections: number
    reason: string
    phase?: 'setup' | 'agent'
  }>
  /**
   * Hosts the policy let through whose names didn't resolve (`metadata.google.internal` outside
   * GCP, say), so the gateway answered 502 with the lookup's error. No policy refused them, so
   * they're never in `blocked`. A record from an older reeval reads it as empty and has them in
   * `blocked`, with a `can't resolve …` or `… has no addresses` reason.
   */
  unresolved: Array<{
    host: string
    port: number
    connections: number
    reason: string
    phase?: 'setup' | 'agent'
  }>
}

/** The image a trial's container started from, and how reeval made it. */
export type TrialImage = {
  ref: string
  /** Content-addressed image id (`sha256:…`). */
  id: string
  agentCli: string | null
  /** The harness image the `install` layers were baked onto: `ref` itself without any. */
  base: string
  /** The `docker({ install })` commands, in order. */
  install: string[]
  /** `docker({ dockerfile })`: the path from the project root and the build context's hash. */
  dockerfile: { path: string; sha256: string } | null
  /**
   * `docker({ from })`: the base as written and the digest the image was built on (a local-only
   * base's image id); `reeval image build` rebuilds it when the tag has moved since.
   */
  from?: { ref: string; digest: string | null }
}

/**
 * The saved image a VM sandbox's trial ran in: the provider's snapshot its VM started from, and
 * the image in it that the trial's container ran, built from the sandbox's image recipe.
 */
export type SandboxBase = {
  /** Who keeps the snapshot: `boat` or `vercel`. */
  provider: 'boat' | 'vercel'
  /** The snapshot's name. */
  snapshot: string
  /** The image in the snapshot the trial's container ran. */
  image: string
  /** The region the snapshot lives in, when regional (e.g. `vercel`). */
  region?: string
  /** The recipe's content key, which names both. */
  key: string
  /** False when a base image couldn't be resolved to a digest, so the key names its tag. */
  pinned: boolean
  /** This run built the snapshot, rather than finding it saved. */
  built: boolean
}

/** The image a `tart()` trial's VM was cloned from. */
export type VmImage = {
  /** The image as `tart({ image })` names it. */
  ref: string
  /** The OCI manifest digest (`sha256:…`) Tart had for it; null for a local VM, which has none. */
  digest: string | null
}

/**
 * What a trial's sandbox gave it and what it used, measured from when the sandbox started
 * until teardown. A value the sandbox can't measure is left out, never estimated.
 */
export type TrialResources = {
  /**
   * `container`: the container's own cgroup, so only the trial's processes count (Docker,
   * Podman). `machine`: the whole VM, its system processes included (`boat()`, `daytona()`,
   * `tart()`).
   */
  scope: 'container' | 'machine'
  /**
   * The VM ran other trials at the same time (`trialsPerMachine` above 1), so its
   * whole-VM usage isn't this trial's: `usage` is left out.
   */
  shared?: true
  /** What the trial ran on. */
  machine: {
    /** The sandbox's provider: `docker`, `podman`, `boat`, `daytona` or `tart`. */
    sandbox: string
    /** The provider's machine size, where it has sizes: `boat({ type })`, `daytona({ size })`. */
    size?: string
    /**
     * The VM's id at its provider, for a VM sandbox: Boat's or Daytona's sandbox id, or the name
     * of `tart()`'s VM on its host.
     */
    id?: string
    /** The name reeval gave the VM, where the provider keeps one apart from its id. */
    name?: string
    /**
     * CPUs the trial could use: the container's CPU quota (a `daytona()` sandbox's too), else the
     * CPUs the VM has (a macOS VM's `sysctl hw.ncpu`).
     */
    vcpus?: number
    /**
     * Memory the trial could use, in bytes: the container's limit (a `daytona()` sandbox's too),
     * else the VM's total (a macOS VM's `sysctl hw.memsize`).
     */
    memoryBytes?: number
  }
  /** What it used; absent when the sandbox gave no readings (a macOS VM has no `/proc`). */
  usage?: {
    /** Milliseconds between the first reading and the last. */
    durationMs: number
    /** Milliseconds between readings while the trial ran. */
    sampleMs: number
    /** CPU time over `durationMs`, in seconds: user and system, every CPU added up. */
    cpuSeconds: number
    /** `cpuSeconds` over `durationMs`: how many CPUs it kept busy on average. */
    avgCores: number
    /**
     * The most CPUs it kept busy over one sample, a reading interval (a reading less than half an
     * interval on joins it); never below `avgCores`, and absent with no sample.
     */
    peakCores?: number
    /**
     * The 95th percentile of the CPUs it kept busy over each sample, as `peakCores` takes them:
     * what it needed but for its busiest twentieth of the time. Absent with no sample.
     */
    p95Cores?: number
    /**
     * The highest memory reading, in bytes, page cache the kernel can reclaim left out: the
     * cgroup's `memory.current` less its `inactive_file`, or the VM's `MemTotal` less
     * `MemAvailable`. Sampled, so a spike between readings is missed.
     */
    peakMemoryBytes?: number
    /**
     * cgroup v2's `memory.peak`, in bytes: the highest `memory.current` the kernel saw since the
     * container started, page cache included, so no spike is missed but it reads higher than
     * `peakMemoryBytes`. `container` scope and `daytona()` on Linux 5.19 or later only.
     */
    cgroupPeakMemoryBytes?: number
    /**
     * How often the container's CPU quota held it back over `durationMs`, from cgroup v2's
     * `cpu.stat`: `periods` is `nr_periods` (quota periods it ran in), `throttledPeriods`
     * `nr_throttled` (those it used up its quota in and waited out) and `throttledSeconds`
     * `throttled_usec`. `container` scope and `daytona()` only.
     */
    throttling?: { periods: number; throttledPeriods: number; throttledSeconds: number }
    /** Bytes the VM's disks read over `durationMs`; `machine` scope only, not `daytona()`. */
    diskReadBytes?: number
    /** Bytes the VM's disks wrote over `durationMs`; `machine` scope only, not `daytona()`. */
    diskWriteBytes?: number
    /**
     * The sandbox went before the last reading (a timeout or cancel): the values stop at the last
     * sample.
     */
    partial?: true
  }
}

/** What one judge call saw, and for a call that failed, why and what was retried first. */
export type JudgeInput = {
  question: string
  model: string
  /** The inputs the call turned on, every key resolved; `state` is what they gave the judge. */
  stateOptions?: ResolvedJudgeStateOptions
  state: { [key: string]: JSONValue }
  /** Captures sent as file parts; refs only, never the PNG bytes. */
  artifacts?: JudgeArtifactRef[]
  /** What the state leaves out and why, e.g. `dist/ (3 files): build output`. */
  dropped?: string[]
  error?: string
  retries?: JudgeRetry[]
}

/** A harness session start that timed out, or failed on a transient error, and was started again. */
export type StartRetry = {
  /**
   * `<harness kind>: session did not become ready within <startTimeout>`, or the transient error
   * the start failed on, such as `Cursor harness failed to start: Cursor's model catalog request
   * failed: HTTP 502 (tried 3 times)`.
   */
  error: string
  /** How long it waited before giving up on that start, or until that start failed. */
  waitedMs: number
}

/**
 * A process the setup steps left running in a Docker sandbox with a `to: 'graders'` secret without
 * `hosts` in its environment: it holds the real value while the agent works.
 */
export type SetupProcess = {
  /** Its command line, cut at 200 characters. */
  command: string
  /** The `to: 'graders'` secrets without `hosts` in its environment, by name. */
  secrets: string[]
}

/** One `c.serve` call that listened. */
export type ServeRecord = {
  /** The command as the eval passed it. */
  command: string
  /** The port it listens on, which the handle and `c.capture` use. */
  port: number
  /** The `PORT` it was given: the port the eval passed, or the one reeval allocated. */
  portEnv: number
  /** It listened on a port other than `PORT`, the one that started listening after it did. */
  detected: boolean
  /** The address it listens on there, e.g. `127.0.0.1`, `::1` or `0.0.0.0`; empty when the sandbox can't tell. */
  address: string
  /** From the command's start until it listened. */
  readyMs: number
}

/** One declared service the trial started and found ready. */
export type ServiceRecord = {
  /** The `defineService` name. */
  name: string
  /** The image it ran: the reference it declares, or the tag reeval built its Dockerfile as. */
  image: string
  /** The image's registry digest (`sha256:…`); absent for an image built locally. */
  digest?: string
  /** When reeval started its container. */
  startedAt: string
  /** From its container's start until it was ready. */
  readyMs: number
  /** `stop` when the eval called its handle's `stop()`, `trial` when the trial's teardown stopped it. */
  stoppedBy: 'stop' | 'trial'
}

/** One `expect` or `expect.require` matcher call, or another language's check, of an older reeval. */
export type AssertionRecord = {
  /**
   * `label` is the supplied `expect` label. Without one, it is the matcher plus its first
   * argument or named subject, cut at 60 characters. Repeats get ` #2`, ` #3`, and later suffixes.
   */
  label: string
  /** The eval gave the label. */
  labelled: boolean
  /** `toHaveFile`, `not.toBe`, `resolves.toBe`, `poll.toBe`. */
  matcher: string
  /**
   * `error`: the matcher couldn't answer (a subject it can't read, an event the harness doesn't
   * report). `not_applicable`: `expect.skip` (or a language runner's equivalent); never fails the
   * trial and leaves the check's pass/fail denominator.
   */
  status: 'pass' | 'fail' | 'error' | 'not_applicable'
  /**
   * A failure didn't end the eval's body: an `expect`. False for `expect.require` and for a check
   * that threw, such as Python's `assert`, which end the body when they fail. True for `expect.skip`.
   */
  soft: boolean
  /** `path:line` of the call in the eval file, relative to the project root, when reeval saw it. */
  at?: string
  /** Why it failed or couldn't answer, or why `expect.skip` marked it not applicable, cut at 1 KB. */
  message?: string
  /** Why the check does not apply (`expect.skip`'s second argument). */
  reason?: string
  /**
   * File matcher target: `toHaveFile`'s path, or `path <pattern>` when a pattern was given.
   * Optional on older records and non-file matchers.
   */
  target?: string
  /**
   * A passing `toHaveFile` / `not.toHaveFile` the agent didn't satisfy (path already matched, or
   * was absent before and after). Optional on older records.
   */
  preSatisfied?: boolean
  /** Async matchers only (`toHaveFile`, `toSucceed`, `.resolves`, `expect.poll`). */
  durationMs?: number
}

/** A `c.observe(name, value)` call: the last value given for the name. */
export type Observation = {
  name: string
  /**
   * Masked like the rest of the record; null where its masked JSON is over 4 KiB and kept in
   * `file` instead.
   */
  value: JSONValue
  /** How many turns the trial had sent when the value was given: 0 before the first. */
  turn: number
  /** sha256 of `value`'s JSON as recorded, masked. Absent on older records. */
  sha256?: string
  /**
   * `observations/<n>.json` in the trial's directory: the value's masked JSON, where it's over
   * 4 KiB. It counts toward the trial's 100 MiB beside its record.
   */
  file?: FileRef
}

/** One grader's result on a trial, from a grader in the eval's `graders`. */
export type GradeRecord = {
  /** The grader's name, unique in its eval: a built-in's is `<kind>:<main argument>` unless it's given one. */
  grader: string
  /**
   * What the grader is: `code` runs its `grade` function on the host, `judge` asks its judge,
   * `builtin` is one of `reeval/graders`' other graders.
   */
  kind: 'code' | 'judge' | 'builtin'
  /** Every name of the `defineGraders` group whose one `grade` call this came from. */
  group?: string[]
  /** What `grade` returned, masked; unset when the grader errored. */
  grade?: JSONValue
  /**
   * In [0, 1]: `score(grade)`, or 1 or 0 for a boolean grade, or 0 when the grader errored; null
   * for a grade that has no score, which is recorded only.
   */
  score: number | null
  /** Its share of the trial's score; 0 records only. */
  weight: number
  /** Whether a score under 1 (or an error) makes the trial's score 0. */
  required: boolean
  /** Why it has no grade: `grade` threw or timed out, or its grade or score wasn't valid. */
  error?: string
  fingerprint: GradeFingerprint
  /** sha256 of the `score` function and the local modules of the file it's defined in; unset without one. */
  scoreDigest?: string
  /** What the grader read from the trial, by content hash, in first-read order. */
  reads: GradeReads
  /** A judge grader's call to each model, and its reference; unset for any other. */
  judge?: JudgeGrade
  durationMs: number
}

/** What a judge grader asked: each model's answer, and the reference it showed. */
export type JudgeGrade = {
  /** One per model, in the grader's order; unset when it errored before asking. */
  calls?: JudgeGradeCall[]
  /** The reference shown, by content; unset without one. */
  reference?: { digest: string; files: number }
  /** What the judge's state leaves out and why, e.g. `dist/ (3 files): build output`. */
  dropped?: string[]
}

/** One model's answer to a judge grader. */
export type JudgeGradeCall = {
  model: string
  /** Yes or no, or the answer it chose. */
  answer: boolean | string
  /** The model's probability of yes, or of the answer it chose, when it gives one. */
  probability?: number
  /** The model id the provider says served the call, when it reports one. */
  resolvedModel?: string
  /** The gateway from the config's `gateway` list the call went through; unset without one. */
  gateway?: GatewayName
  /** What the gateway says the call cost, in US dollars; unset when it names none. */
  costUsd?: number
  /** The call's cost: the gateway's, else its tokens at list prices; unset with neither. */
  cost?: CostUsd
  /** The call's tokens, when the provider reported them. */
  usage?: TokenUsage
  /** Transient provider errors retried on the way to the answer. */
  retries?: JudgeRetry[]
}

/** What makes two grades of the same trial comparable: equal digests, the same grade. */
export type GradeFingerprint = {
  /** sha256 over the other parts. */
  digest: string
  /**
   * sha256 of the grader's name, its `files` and its `grade` function, with the local modules of
   * the file it's defined in; for a judge grader, of its name, question, answers, inputs and models.
   */
  code: string
  /** sha256 of the `data` files' content; unset without `data`. */
  data?: string
  /** sha256 of the `env` sandbox's recipe, its egress and the id of the image it ran; unset without `env`. */
  image?: string
  /** sha256 of a judge grader's reference, by each file's content; unset without one. */
  reference?: string
  /** The grader's `revision`, when set. */
  revision?: number
  /** A built-in's code version, which reeval bumps when what it grades changes. */
  version?: number
}

/** A built-in grader of `reeval/graders`, by its kind in grader names. */
export type BuiltinKind =
  | 'used-skill'
  | 'called-tool'
  | 'called-mcp'
  | 'ran'
  | 'searched'
  | 'fetched'
  | 'wrote'
  | 'in-diff'
  | 'not-in-diff'
  | 'has-file'
  | 'succeeded'
  | 'within-limits'
  | 'turns'
  | 'tokens'
  | 'cost'
  | 'duration'
  | 'page-status'
  | 'no-page-errors'
  | 'observed'

/**
 * A built-in grader as data, as the config's `graders` and another language declare one: its
 * kind, the arguments its factory takes before the options, and the options that are data.
 */
export type BuiltinGraderData = {
  builtin: BuiltinKind
  /**
   * The factory's arguments before its options, e.g. `['http-retries']` for
   * `usedSkill('http-retries')`: JSON, with a regular expression as `{ regexp, flags? }`.
   */
  args?: JSONValue[]
  /** In place of `<kind>:<main argument>`, to tell two of one kind apart in one eval. */
  name?: string
  /** Its share of the trial's score. Default 1; 0 records only. */
  weight?: number
  /** A failed natural pass (or an error) makes the trial's score 0. Default false. */
  required?: boolean
}

/** A grader as `--dry-run` lists it. */
export type PlannedGrader = {
  name: string
  kind: GradeRecord['kind']
  weight: number
  required: boolean
  /**
   * A built-in or judge grader whose grade has no score: it records the grade and counts for
   * nothing.
   */
  recordsOnly?: true
}

/** The trial's observations, captures and kept files a grader read, by content hash. */
export type GradeReads = {
  observations?: Array<{ name: string; sha256: string }>
  artifacts?: Array<{ name: string; sha256: string }>
  files?: Array<{ path: string; sha256: string }>
}

/** Full per-trial payload, written to disk by the worker. */
export type EvalRecord = {
  /** When the worker began the trial (its scheduler lease), for start order across the run. */
  startedAt?: string
  outcome: Exclude<Outcome, 'skipped'>
  error: TrialError | null
  /** See `TrialRecord.failure`. */
  failure?: TrialFailure
  /**
   * True when the eval body read `turn.status` (so a mid-turn error was intentional). False when a
   * turn errored and the body never inspected status. Absent on older records.
   */
  turnStatusRead?: boolean
  turns: TurnRecord[]
  /** Workspace changes over the whole eval. */
  diff: Diff | null
  /** Each foreground `c.exec`: its last try's output, and `durationMs` over all its tries. */
  checks: Array<
    { command: string; durationMs: number } & ExecResult & {
        /** See `TrialRecord.checks`. */
        label?: string
        /** See `TrialRecord.checks`. */
        turn?: number
        /** The `retries` it was given, when more than 0. */
        retries?: number
        /** Every try, in order, when it was given `retries`. */
        tries?: Array<ExecResult & { durationMs: number }>
      }
  >
  /** An older reeval's `expect` and `expect.require` matcher calls that settled, in call order; unset with none. */
  assertions?: AssertionRecord[]
  /** See `TrialRecord.observations`. */
  observations?: Observation[]
  /** See `TrialRecord.grades`. */
  grades?: GradeRecord[]
  /** See `TrialRecord.score`. */
  score?: number
  /** Oracle verification outcome for an oracle trial. */
  oracleCheck?: OracleCheckRecord
  /**
   * An older reeval's `c.judge()` verdicts, in call order, with `retries` when transient provider
   * errors were retried on the way to the verdict. `call` is the call's place among the trial's
   * `c.judge()` calls, failed ones included, which its judgment key is numbered by.
   */
  judgements: Array<
    Verdict & {
      retries?: JudgeRetry[]
      call?: number
      usage?: TokenUsage
      /** The judge call's own label, when it had one. */
      label?: string
      /** The `toPass` assertion label that consumed this verdict, when linked. */
      assertion?: string
    }
  >
  /** Session starts that didn't become ready in time, or failed on a transient error, and were started again. */
  startRetries?: StartRetry[]
  timings: PhaseTimings
  /** Skills, rules and MCP config visible to the agent, by content hash. */
  context?: Array<{ path: string; sha256: string }>
  /** What each `c.judge()` call of an older reeval saw, in call order, including calls that errored. */
  judgeInputs?: JudgeInput[]
  environment?: EnvironmentRecord
  image?: TrialImage | null
  /** See `TrialRecord.vmImage`. */
  vmImage?: VmImage
  /** See `TrialRecord.sandboxBase`. */
  sandboxBase?: SandboxBase
  /** See `TrialRecord.resources`. */
  resources?: TrialResources
  /** Names of the variables and secrets set in the sandbox, and of the brokered secrets among them. */
  env?: { vars: string[]; secrets: string[]; brokered: string[] }
  /** The environment's setup steps as they ran, output redacted later. */
  setup?: Array<{ run: string; exitCode: number | null; durationMs: number; output: string }>
  /** See `TrialRecord.setupProcesses`. */
  setupProcesses?: SetupProcess[]
  /** See `TrialRecord.serves`. */
  serves?: ServeRecord[]
  /** See `TrialRecord.services`. */
  services?: ServiceRecord[]
  egress?: EgressRecord
  /** See `TrialRecord.servedModels`. */
  servedModels?: string[] | null
  /** See `TrialRecord.askedModels`. */
  askedModels?: string[]
  /** See `TrialRecord.upstreams`. */
  upstreams?: Array<{ provider: string; calls: number }>
  /** See `TrialRecord.reportedCostUsd`. */
  reportedCostUsd?: number
  /** See `TrialRecord.secretWarnings`. */
  secretWarnings?: SecretWarning[]
  /** See `TrialRecord.timeSplit`. */
  timeSplit?: TimeSplit
  /**
   * PNGs from `c.capture()`. Bytes live in a sidecar next to this JSON
   * (`<stem>.artifacts/<name>.png`) so redact never touches them.
   */
  artifacts?: Array<{
    name: string
    mediaType: 'image/png'
    sha256: string
    bytes: number
    capture: CaptureArtifactMeta
  }>
  /**
   * Tokens the capture vision loop used. Infrastructure only: never harness
   * `usage`, effort, compare or lift.
   */
  captureUse?: CaptureUseSpend
  /**
   * Every `c.decide()` call, in call order: written to decisions.jsonl and as trajectory.jsonl's
   * `decision` lines, never into the history record.
   */
  decisions?: DecisionRecord[]
  /** See `TrialRecord.snapshots`. */
  snapshots?: Snapshot[]
  /**
   * See `TrialRecord.workspace`. Its archive and manifest wait in a sidecar next to this JSON
   * (`<stem>.workspace/`), and `sha256` is the archive's.
   */
  workspace?: KeptWorkspace & { sha256?: string }
}

/**
 * The workspace as the trial left it, kept whole in its directory as `workspace.tar.gz`, with
 * `workspace.json` listing each file's hash, or why it wasn't.
 */
export type KeptWorkspace = {
  /** Regular files and symbolic links kept. */
  files: number
  /** The compressed archive's size; 0 when it wasn't kept. */
  bytes: number
  /** Directories left out by name, such as `node_modules/` and `.git/`, at most 50. */
  excluded: string[]
  /** Text files whose secret-looking values were masked, at most 50. */
  masked: string[]
  /**
   * Files left out because the secret scan found a value masking can't reach (in a binary or
   * UTF-16 file, or in the path), at most 50.
   */
  dropped: string[]
  /**
   * Why it wasn't kept: `size` when it was over 200 MiB uncompressed, or with the trial's large
   * observed values over 100 MiB compressed, or the run's kept workspaces passed 5 GiB; `error`
   * when the sandbox couldn't archive it; null when it was.
   */
  skipped: { cause: 'size' | 'error'; message: string } | null
}

/**
 * A copy of the trial's workspace, taken in the sandbox (never recorded into the history
 * folder), or why it wasn't.
 */
export type Snapshot = {
  /** `final` after the checks, or `turn-<n>` after the nth `c.send`. */
  name: string
  /** A plain directory, or a gzipped tarball with `snapshot: { compress: true }`. */
  form: 'dir' | 'tar.gz'
  /**
   * Where it is, relative to the run's directory in `.reeval/runs`:
   * `<eval>/<cell>/<n>/snapshots/<name>` (with `.tar.gz` when compressed); null when it wasn't
   * taken.
   */
  path: string | null
  /** Its size on disk: the directory's files, or the tarball; 0 when it wasn't taken. */
  bytes: number
  /** Regular files and symbolic links in it. */
  files: number
  /** Directories left out by name, such as `node_modules/` and `.git/`, at most 50. */
  excluded: string[]
  /** Text files whose secret-looking values were masked, at most 50. */
  masked: string[]
  /** Binary files left out because they held a secret-looking value, at most 50. */
  dropped: string[]
  /**
   * Why it wasn't taken: `size` when the workspace was over its form's cap, `error` when the
   * sandbox couldn't archive it; null when it was.
   */
  skipped: { cause: 'size' | 'error'; message: string } | null
}

/** `snapshot`: the shorthand, or the object that also picks the form. */
export type SnapshotOption = boolean | 'turns' | SnapshotOptions

/** `snapshot` as an object, merged field by field over the levels above. */
export type SnapshotOptions = {
  /** `true` after the checks, `'turns'` after each `c.send` too, `false` never. Default `true`. */
  when?: boolean | 'turns'
  /** Write each as `<name>.tar.gz` instead of a directory. Default `false`. */
  compress?: boolean
}

/** `snapshot` once every level is merged. */
export type ResolvedSnapshot = { when: boolean | 'turns'; compress: boolean }

/** How a saved PNG was produced. Persist the live window, not the string `'full-page'`. */
export type CaptureArtifactMeta = {
  port: number
  path: string
  viewport?: CaptureWindow
  /** Saved PNG used `captureBeyondViewport`. */
  fullPage?: boolean
  /** Goal strings only; wait beats omitted. */
  instructions?: string[]
  use?: { model: string; moves: number }
  /** The page's document status, as `Capture.status` has it. */
  status?: number
  /** How many page errors the page had; absent when none. */
  pageErrors?: number
  /** How many console error messages the page logged; absent when none. */
  consoleErrors?: number
  /** `artifacts/<name>.capture.json`: the page facts, a `CapturePage`. */
  page?: FileRef
  /** Set on the screenshot taken as one of the capture's instructions ended. */
  step?: CaptureStep
}

/**
 * One instruction of a capture, as it ended. Its screenshot is `artifacts/<name>.step-<index>.png`,
 * beside the capture's own `artifacts/<name>.png`.
 */
export type CaptureStep = {
  /** The capture's name. */
  of: string
  /** Its place among the capture's goal strings, from 1. */
  index: number
  instruction: string
  /** Moves made on the page for it. */
  moves: number
  /** Milliseconds from its first look at the page to its screenshot. */
  ms: number
  /**
   * `final`: the model marked a move as finishing it. `done`: the model said the goal was met.
   * `stopped`: it stopped the capture (its timeout, the move cap, a repeated move or an error).
   */
  ended: 'final' | 'done' | 'stopped'
}

/** Trial-level capture vision spend; not harness usage. */
export type CaptureUseSpend = {
  model: string
  moves: number
  usage: TokenUsage | null
}

/**
 * A file part of a decision's state as it's recorded: its bytes' hash and size instead of the
 * bytes, and the capture it is, when it's one of the trial's.
 */
export type DecisionFileRecord = {
  type: 'file'
  mediaType: string
  filename?: string
  sha256?: string
  bytes?: number
  /** A URL the provider was sent instead of bytes, masked. */
  url?: string
  /** The `c.capture()` name whose PNG this is. */
  capture?: string
}

/** One part of a decision's state as it's recorded. */
export type DecisionStateRecord =
  | { type: 'text'; text: string }
  | { type: 'json'; value: JSONValue }
  | DecisionFileRecord

/** One question's answer, as the AI SDK returns it. */
export type DecisionAnswerRecord =
  | { type: 'boolean'; probability: number }
  | { type: 'choice'; choice: string; probabilities?: Record<string, number> }
  | { type: 'score'; score: number; probabilities?: Record<string, number> }
  | { type: 'box'; box: { top: number; bottom: number; left: number; right: number } }

/**
 * One `c.decide()` call, masked as it was sent: a step of the task, never graded and never part
 * of the agent's usage or cost.
 */
export type DecisionRecord = {
  /** `'provider/model'`, or a model object's `provider/modelId`. */
  model: string
  /** The model id the provider says answered, when it reports one. */
  resolvedModel?: string
  /** The gateway from the config's `gateway` list the call went through; unset for a model object. */
  gateway?: GatewayName
  /** How many turns the trial had sent when it was asked: 0 before the first. */
  turn: number
  startedAt: string
  durationMs: number
  /** What the model was shown: a string, a JSON object, or parts. */
  state: string | { [key: string]: JSONValue } | DecisionStateRecord[]
  /** The questions, by id, as the AI SDK takes them. */
  questions: { [id: string]: JSONValue }
  /** Each question's answer, by id; empty when the call failed. */
  answers: Record<string, DecisionAnswerRecord>
  /** Null when the provider reported none, or the call failed. */
  usage: TokenUsage | null
  warnings?: JSONValue[]
  providerMetadata?: { [provider: string]: JSONValue }
  /** What the gateway says the call cost, in US dollars; unset when it names none. */
  costUsd?: number
  /** Why the call failed, after the AI SDK's retries. */
  error?: string
}

/** What a trial's `c.decide()` calls used: never the agent's `usage` or cost. */
export type DecisionUseSpend = {
  calls: number
  usage: TokenUsage | null
  /** The calls' cost the gateways named, in US dollars; unset when none named one. */
  costUsd?: number
}

/** Which environment ran as the baseline, so the studio can show it. */
export type EvalCompareMeta = {
  /** The baseline's environment name. */
  baseline: string
  /**
   * Not written, since a compare names its baseline. A record that has it ran the eval's cascaded
   * environment (`'environment'`) or an empty one named `baseline` (`'empty'`) as the baseline.
   */
  from?: 'environment' | 'empty'
}

/** How an eval was sized for the plan: what it asked for, and what a suite changed. */
export type EvalPlan = {
  harnesses: number
  /** Variants run, of those the eval compares; null without `compare`. */
  variants: { run: number; of: number } | null
  /** Set when the eval compares variant cells. */
  compare?: EvalCompareMeta
  /** The eval's questions, answered after its trials; unset without any, or when a suite dropped them all. */
  questions?: PlannedQuestion[]
  /** Trials per cell; with `bestOf`, the most a cell runs. */
  trials: number
  /** Set by `trials: { bestOf }`: each cell stops once a majority of this many trials agree. */
  bestOf?: number
  /** Per-trial score threshold (0 to 1, default `1`). */
  minScore: number
  /** Whether this eval's gates can fail the run (`false` when report-only or `suite.gate: false`). */
  gated: boolean
  /** Resolved CI gates with provenance (`source: 'eval' | 'suite'`). Empty when report-only. */
  gates: ResolvedGate[]
  totalTrials: number
  /** The case and environment pairs `where` left out of this case; unset when none. */
  excluded?: ExcludedPair[]
  /**
   * On a case of a pooled family, every pair `where` left out of any of its cases, so the record
   * keeps a case it left out everywhere; unset when none.
   */
  familyExcluded?: ExcludedPair[]
  /** The environments `--trait` left out; unset when none. */
  traitExcluded?: string[]
  notes: string[]
  /** Why the eval doesn't run at all, e.g. a suite's agent filter left none. */
  skip?: string
  /** Warnings about the eval's setup, e.g. a moving git ref. */
  warnings: string[]
  /** Its sandbox runs as root, with capabilities added back or with host devices; empty for a skipped eval. */
  sandboxWarnings: SandboxWarning[]
  /** Secrets any of its trials brokers, as `NAME → host, host`. */
  brokered: string[]
  /** Each distinct egress policy its trials run under, by environment and agent. */
  egress: PlanEgress[]
  /** Each distinct git workspace its trials start from, as `repo#ref:path`. */
  workspaces: string[]
  /** Resolved camera defaults when any field is set. */
  capture?: CaptureOptions
  /** The eval's graders, the config's and suite's included; unset without any. */
  graders?: PlannedGrader[]
}

/**
 * A `SandboxWarning` describes a sandbox with more privilege than the default `reeval` user:
 * `docker({ root: true })`, `docker({ capabilities })` or `docker({ devices })`. One per level that set such a sandbox,
 * however many evaluations inherit it.
 */
export type SandboxWarning = {
  kind: 'root' | 'capabilities' | 'devices'
  /** Which level set the sandbox. */
  level: 'config' | 'group' | 'eval'
  /**
   * The value is the level as reeval names it: the `reeval.config.ts` file, or the eval file,
   * such as `evals/installs-deps.eval.ts`.
   */
  where: string
  /** The evaluation file that sets it, for a group or evaluation; null for the config. */
  file: string | null
  /** The capabilities added back, for `capabilities`. */
  capabilities?: string[]
  /** The host devices passed in, for `devices`. */
  devices?: string[]
  /** The line reeval prints after `⚠  Warning:`, in red for root and orange for the others. */
  message: string
}

/** One phase's egress policy, and the hosts a restricted one allows on top of its own. */
export type PlannedPhaseEgress = { policy: EgressPolicy; auto: string[] }

/** One environment's egress on one harness, as the `--dry-run` table prints it. */
export type PlanEgress = {
  environment: string
  harness: string
  /** The policy as the plan prints it (`proxy` for the default), without the automatic hosts. */
  policy: string
  auto: string[]
}

/**
 * A trial's egress: the agent phase's policy (the harness's start, its turns and the checks),
 * and `setup`'s when the setup phase (files and setup steps) runs under another.
 */
export type PlannedEgress = PlannedPhaseEgress & { setup?: PlannedPhaseEgress }

/** Set when a trial is registered, so the reporter has it even for skipped trials. */
export type TrialMeta = {
  name: string
  groups: string[]
  tags: string[]
  /** The eval's `revision`, as the cascade resolved it; unset when no level sets one. */
  revision?: Revision
  /** Hashes of the eval's own source: what the `sources` fingerprint part covers but `revision`. */
  source: EvalSource
  cell: Cell
  n: number
  /** The agent, then the role (with `compare`), plus `#n` when it has several trials. */
  label: string
  agent: Agent
  sandbox: SandboxDescriptor
  /** The levels that set its sandbox and agent: `reeval.config.ts`, `suites.pr`, `group("net")` or `defineEval`; with `pluginBuilds`, the environment its plugin builds come from (`environment review in evals/review.eval.ts`). */
  setBy: { sandbox: string; agent: string; pluginBuilds?: string }
  /** Per-trial score threshold (0 to 1, default `1`). */
  minScore: number
  /** Whether this eval's gates can fail the run. */
  gated: boolean
  /** Resolved CI gates with provenance (`source: 'eval' | 'suite'`). Empty when report-only. */
  gates: ResolvedGate[]
  /**
   * Set by `trials: { bestOf }`: past the majority's first trials, this one runs only when the
   * cell's earlier trials haven't reached a majority.
   */
  bestOf?: number
  /** The secrets this trial brokers, as `NAME → host, host`. */
  brokered: string[]
  /**
   * The host variables its secrets read, by name: the CLI's own process masks their values on
   * screen, since the trial's worker is the only other process that knows them.
   */
  secretVars: string[]
  egress: PlannedEgress
  /** The git repository its workspace starts as, which the CLI fetches before any trial. */
  workspace?: GitWorkspace
  /** The paths its environment's `files` write, layered and sorted; unset when there are none. */
  files?: string[]
  /** Its environment's plugins, layered: a local one's name and parts, else its source. */
  plugins?: string[]
  /** Its environment's plugins with a `build`, layered, which preflight builds into its image. */
  pluginBuilds?: PluginSource[]
  /** The names of the services its eval declares, which preflight checks Docker for; unset when there are none. */
  services?: string[]
  /** The sandboxes its graders' `env` start once its task returns, whose images preflight prepares. */
  graderSandboxes?: Array<{ grader: string; sandbox: SandboxDescriptor }>
  /**
   * The host files it reads, by absolute path: what its file's load read, then what its
   * environment and sandbox name. Set only when the run context asks for `inputs`.
   */
  inputs?: LocalInput[]
  plan: EvalPlan
  /** Why this trial does not run, e.g. it already completed in a resumed run. */
  skip?: string
  /** Set when the eval is a case of an eval with `cases`. */
  family?: FamilyMeta
  /** The gateway its harness resolved to; unset when no config, profile or pin names one. */
  gateway?: ResolvedGateway
  /**
   * Its judge's `'provider/model'`, as the config, profile, groups and eval set it, and the
   * gateway its calls go through, so the run checks the judge's key before any trial starts.
   * Unset for a fake judge, a model object, or none.
   */
  judge?: { model: string; gateway?: GatewayName }
  /** Oracle metadata when this trial runs an oracle (`defineOracle`). */
  oracle?: OracleCellMeta
}

/** Where a cell's harness resolved in the `gateway` list, and the entries before it that couldn't serve it. */
export type ResolvedGateway = {
  name: GatewayName
  skipped: Array<{ gateway: GatewayName; why: string }>
}

/** A case's place in its eval with `cases`. */
export type FamilyMeta = {
  /** `file › group › … › template`, like an eval id with the name template in place of the name. */
  id: string
  /** The name template, e.g. `fixes $id`. */
  name: string
  /** This case's index in the list, from 0. */
  case: number
  /** How many cases the list has. */
  cases: number
}

/** Small summary carried through the engine's task metadata. */
export type EvalMeta = {
  outcome: EvalRecord['outcome']
  errorKind: ErrorKind | null
  /** What the task threw, without its stack. */
  failure?: Omit<TrialFailure, 'stack'>
  judgements: Array<Pick<Verdict, 'verdict' | 'score' | 'threshold'> & { question: string }>
  /** Each turn that ended in an error, as `turn 2 error: <message>`, so a failure shows why. */
  turnErrors?: string[]
  /** Each check that failed or couldn't answer, in call order, its message's first line. */
  failedChecks?: Array<{ label: string; at?: string; message: string }>
  /** Its sandbox couldn't be prepared: reported once per sandbox, and it has no artifacts. */
  prepare?: { ref: string | null; stage: string }
}

export type RunContext = {
  runId: string
  stagingDir: string
  config: ResolvedConfig
  /** `reeval run --trials n`: overrides every level. */
  trials?: number
  /** `reeval run --tag` and the profile's tags: each is a tag, or `!tag` to exclude; all must hold. */
  tags: string[]
  /** `reeval run --trait`: the cells to run, by their environment's traits; all must hold. */
  traits?: TraitFilter[]
  /** `reeval run --cell`: only trials on these cell keys or `cell#n` ids. */
  cells?: string[]
  /** `reeval run --oracle` or suite `oracle`: run oracles instead of agents (`true` for all, or named). */
  oracle?: true | string[]
  /** How many trials run at once, across the run. */
  concurrency: number
  suite: ResolvedSuite | null
  /** Absolute path to the loaded TS/JS config file, for workers loading runtime config/suite graders. */
  configPath?: string
  /** `-v` (1) or `-vv` (2) streams the trials' debug lines; 0 only writes debug.log. */
  verbosity?: 0 | 1 | 2
  /** The config file, relative to the current directory, for the debug trace; unset without one. */
  configFile?: string
  /** Trial keys already finished when this run was resumed; workers register them as skip. */
  completed?: string[]
  /**
   * What Cursor's model catalog says of each planned Cursor model's effort, as preflight read it
   * for the run's key; unset before then, or without a key.
   */
  cursorEfforts?: CursorEfforts
  /** Where the trials' sandboxes run: `cloud` on a cloud run's own machines; here when unset. */
  placement?: 'cloud'
  /** `reeval run --dry-run --json`: each trial lists the host files it reads in `inputs`. */
  inputs?: boolean
}

/**
 * What a host file is to the run: `eval` the eval file, `module` a file its load imported, `read`
 * one it read, `tsconfig` a tsconfig.json or jsconfig.json it read, `config` and `env-file` the config
 * and its `.env` files, `lockfile` a lockfile reeval records, and the rest what the environment
 * or sandbox names: `file` (`file()` and `directory()`), `rules`, `workspace` (a local `git()`),
 * `skill`, `plugin`, `npm` (a local package spec), `marketplace` (a local one),
 * `dockerfile`, `docker-context` and `plugin-build` (a local plugin's build context).
 */
export type LocalInputKind =
  | 'eval'
  | 'module'
  | 'read'
  | 'tsconfig'
  | 'config'
  | 'env-file'
  | 'lockfile'
  | 'file'
  | 'rules'
  | 'workspace'
  | 'skill'
  | 'plugin'
  | 'npm'
  | 'marketplace'
  | 'dockerfile'
  | 'docker-context'
  | 'plugin-build'

/** One host file or directory a run reads. */
export type LocalInput = {
  /**
   * Absolute; a directory for a `workspace`, a `marketplace` or a local git `skill` or `plugin`
   * repository (a file for any other `skill` or `plugin`, and for an `npm` tarball).
   */
  path: string
  kind: LocalInputKind
  /** The symlink, inside a skill or plugin, it was reached through, when it's outside that folder. */
  via?: string
  /** Set when `path` is a symlink in a skill or plugin: the absolute path it resolves to. */
  symlinkTo?: string
}

/**
 * Cursor's model catalog on each model's effort: the parameter that names it, with the levels it
 * lists, or null when it lists none.
 */
export type CursorEfforts = Record<string, { param: string; levels: string[] } | null>
