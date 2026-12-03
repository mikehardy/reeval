// Browser-safe types for eval-level `questions`: persisted answer shapes, trace sidecars,
// the storage-agnostic read-only `EvalQuerySource` interface, and Studio ask request/response.
import type { FileRef } from '../history/types.ts'
import type { Outcome } from '../types.ts'

/** Token usage for a question model run. */
export type QuestionTokenUsage = {
  input: number
  output: number
  cacheRead?: number
  cacheWrite?: number
  reasoning?: number
}

/** A grounded citation back to a specific trial, step, or file. */
export type QuestionCitation = {
  trialId: string
  step?: number
  file?: string
}

/** Shared fields persisted on every eval-level question answer. */
export type QuestionAnswerBase = {
  question: string
  /** `'provider/model'`, or `'fake'` for `fakeExplain()`. */
  model: string
  /** The model id the provider reported serving, when available. */
  resolvedModel?: string
  costUsd: number
  durationMs: number
  tokens: QuestionTokenUsage
  toolCalls: number
  /** `<eval-slug>/questions/<index>.json` (prompt + tool calls), when artifacts are kept. */
  trace?: FileRef
  /** Non-gating runtime error; recorded without failing the run. */
  error?: string
}

/** A freeform eval-level question answer. */
export type FreeformQuestionAnswer = QuestionAnswerBase & {
  mode: 'freeform'
  answer: string
  citations?: QuestionCitation[]
}

/** One blinded order judgment (`A`, `B`, or `tie`) and its concise reasoning. */
export type PairOrderJudgment = {
  pick: 'A' | 'B' | 'tie'
  reasoning: string
}

/** One matched `(baseline#i, variant#i)` pair's reconciled verdict and both order passes. */
export type PairwisePairResult = {
  agentId: string
  baseline: string
  variant: string
  baselineTrialId: string
  variantTrialId: string
  verdict: 'win' | 'loss' | 'tie' | 'inconsistent'
  reasoning: string
  orders: { ab: PairOrderJudgment; ba: PairOrderJudgment }
}

/** Aggregated pairwise verdicts for one `(agentId, baseline, variant)` comparison. */
export type PairwiseSummaryRow = {
  agentId: string
  baseline: string
  variant: string
  wins: number
  losses: number
  ties: number
  inconsistent: number
  total: number
}

/** A blinded pairwise eval-level question answer. */
export type PairwiseQuestionAnswer = QuestionAnswerBase & {
  mode: 'pairwise'
  summary: PairwiseSummaryRow[]
  pairs: PairwisePairResult[]
}

/** One persisted answer under `EvalEntry.answers`. */
export type QuestionAnswer = FreeformQuestionAnswer | PairwiseQuestionAnswer

// ── Trace sidecar (`<eval-slug>/questions/<index>.json`) ─────────────────────────────────────

export type QuestionTraceToolCall = {
  step: number
  toolName: string
  input: unknown
  output: unknown
}

export type QuestionTracePass = {
  /** For pairwise passes, e.g. `baseline#1 vs variant#1 (A/B)`. */
  label?: string
  system: string
  prompt: string
  toolCalls: QuestionTraceToolCall[]
  output?: unknown
  error?: string
}

/** Redacted prompt and tool-call trace written to `<eval-slug>/questions/<index>.json`. */
export type QuestionTrace = {
  question: string
  mode: 'freeform' | 'pairwise'
  model: string
  resolvedModel?: string
  passes: QuestionTracePass[]
}

// ── Studio API shapes ────────────────────────────────────────────────────────────────────────

export type AskQuestionRequest = {
  question: string
  pairwise?: boolean
  model?: string
}

export type AskQuestionResponse = {
  answer: QuestionAnswer
  trace: QuestionTrace
}

// ── Storage-agnostic read-only EvalQuerySource ───────────────────────────────────────────────

export type EvalQuestionGraderMeta = {
  name: string
  kind: 'code' | 'builtin' | 'judge'
}

export type EvalQuestionCellMetrics = {
  cellKey: string
  agent: string
  variant: string
  role: 'baseline' | 'variant' | 'standalone'
  passRate: number | null
  passAtK: Record<number, number>
  passHatK: number | null
  steps: number | null
  passingSteps: number | null
  toolCalls: number | null
  passingToolCalls: number | null
  durationMs: number | null
  passingDurationMs: number | null
  costUsd: number | null
  costPerSuccess: number | null
  lift?: {
    vs: string
    points: number
    lo: number
    hi: number
    verdict: string
  }
}

export type EvalQuestionTrialRow = {
  trialId: string
  agent: string
  variant: string
  outcome: Outcome
  score: number | null
  tokens: {
    input: number | null
    output: number | null
    cacheRead: number | null
    cacheWrite: number | null
    reasoning: number | null
  }
  steps: number | null
  toolCalls: number
  costUsd: number | null
  durationMs: number
  failingGraders: Array<{ grader: string; reason: string }>
}

export type EvalQuestionContext = {
  evalName: string
  taskPrompts: string[]
  compare: {
    baseline: string
    variants: string[]
    agents: string[]
  } | null
  graders: EvalQuestionGraderMeta[]
  minScore: number
  cells: EvalQuestionCellMetrics[]
  trials: EvalQuestionTrialRow[]
}

export type GraderResultsQuery = {
  trialId?: string
  grader?: string
  passed?: boolean
  variant?: string
  agent?: string
}

export type GraderResultRow = {
  trialId: string
  agent: string
  variant: string
  grader: string
  kind: 'code' | 'builtin' | 'judge'
  score: number | null
  passed: boolean
  weight: number
  required: boolean
  reason: string | null
  answer: string | null
  error: string | null
}

export type ToolCallsQuery = {
  trialId?: string
  toolName?: string
  status?: 'ok' | 'error'
  offset?: number
  limit?: number
}

export type ToolCallRow = {
  trialId: string
  step: number
  turn: number
  toolName: string
  argsSummary: string
  status: 'ok' | 'error'
  error: string | null
  durationMs: number | null
}

export type TrialDiffQuery = {
  trialId: string
  path?: string
  statOnly?: boolean
  offset?: number
  limit?: number
}

export type TrialDiffResult = {
  trialId: string
  files: Array<{ status: string; path: string }>
  diff: string | null
  totalLines: number
  truncated: boolean
  nextOffset: number | null
}

export type TrialTranscriptQuery = {
  trialId: string
  mode?: 'outline' | 'full'
  fromStep?: number
  toStep?: number
}

export type TranscriptStepOutline = {
  step: number
  turn: number
  summary: string
  toolCalls: string[]
  tokens: {
    input: number | null
    output: number | null
    cacheRead: number | null
    cacheWrite: number | null
    reasoning: number | null
  }
  durationMs: number | null
}

export type TranscriptFullEntry = {
  step: number
  turn: number
  type: string
  text?: string
  toolName?: string
  input?: string
  output?: string
  ok?: boolean | null
  durationMs?: number | null
}

export type TrialTranscriptResult = {
  trialId: string
  mode: 'outline' | 'full'
  totalSteps: number
  truncated: boolean
  nextStep: number | null
  outline?: TranscriptStepOutline[]
  entries?: TranscriptFullEntry[]
}

export type SearchTrialsQuery = {
  pattern: string
  scope: 'transcript' | 'diff' | 'files' | 'graders'
  trialIds?: string[]
  variant?: string
  limit?: number
}

export type SearchTrialMatch = {
  trialId: string
  scope: 'transcript' | 'diff' | 'files' | 'graders'
  location: string
  snippet: string
}

export type TrialFileQuery = {
  trialId: string
  path: string
  offset?: number
  limit?: number
}

export type TrialFileResult = {
  trialId: string
  path: string
  found: boolean
  content: string | null
  totalLines: number
  truncated: boolean
  nextOffset: number | null
  note?: string
}

export type AggregateMetric = 'count' | 'passRate' | 'sum' | 'mean' | 'median' | 'p95'

export type AggregateField =
  | 'inputTokens'
  | 'outputTokens'
  | 'cacheReadTokens'
  | 'cacheWriteTokens'
  | 'reasoningTokens'
  | 'steps'
  | 'toolCalls'
  | 'costUsd'
  | 'durationMs'
  | 'score'

export type AggregateTrialsQuery = {
  groupBy: 'variant' | 'agent' | 'outcome' | 'grader'
  metrics: AggregateMetric[]
  field?: AggregateField
  filters?: {
    variant?: string
    agent?: string
    outcome?: Outcome
    grader?: string
  }
}

export type AggregateGroupRow = {
  group: string
  count: number
  passRate?: number | null
  sum?: number | null
  mean?: number | null
  median?: number | null
  p95?: number | null
  choices?: Record<string, number>
}

export type AggregateTrialsResult = {
  groupBy: AggregateTrialsQuery['groupBy']
  field: AggregateField | null
  groups: AggregateGroupRow[]
}

/** Storage-agnostic read-only interface scoped to one eval inside one run. */
export interface EvalQuerySource {
  getContext(): Promise<EvalQuestionContext>
  listGraderResults(query?: GraderResultsQuery): Promise<GraderResultRow[]>
  listToolCalls(query?: ToolCallsQuery): Promise<ToolCallRow[]>
  getTrialDiff(query: TrialDiffQuery): Promise<TrialDiffResult>
  getTrialTranscript(query: TrialTranscriptQuery): Promise<TrialTranscriptResult>
  searchTrials(query: SearchTrialsQuery): Promise<SearchTrialMatch[]>
  getTrialFile(query: TrialFileQuery): Promise<TrialFileResult>
  aggregateTrials(query: AggregateTrialsQuery): Promise<AggregateTrialsResult>
}
