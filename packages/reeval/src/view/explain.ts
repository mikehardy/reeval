// What `reeval explain` writes: one LLM reading of a digest of facts, with every claim's citations
// checked. Browser-safe, so the studio's Explain tab renders the same document the CLI prints.

/** Bumped when the system prompt or output schema changes: an older explanation is superseded. */
export const EXPLAIN_PROMPT_VERSION = 'explain-v15'
/** Bumped when the digest's shape or selection rules change. */
export const DIGEST_VERSION = 16

export type Confidence = 'high' | 'medium' | 'low'

export type ExplainClaimRole = 'finding' | 'caveat' | 'action'

export type ExplainClaim = {
  text: string
  /** Fact (`F3`), evidence (`E2`, `E2:L39`), trial (`r2/scaffold/reeval-good#1`) or check ids. */
  cites: string[]
  confidence: Confidence
  /** Exact spans from the cited evidence; a claim whose quote isn't there is dropped. */
  quotes?: string[]
  /** Numbers in the text that no cited fact or evidence contains. */
  unverifiedNumbers?: string[]
  /** Eval id this claim is about, when resolved from trial cites. */
  evalId?: string
  /** Section role. */
  role?: ExplainClaimRole
  /** Trial cites resolved to ids and paths. */
  trials?: Array<{ trialId: string; path: string }>
}

export type AnomalyKind = 'reeval-bug' | 'eval-design' | 'judge' | 'noise' | 'other'
export type ExplainAnomaly = {
  text: string
  kind: AnomalyKind
  cites: string[]
  /** Numbers in the text that no cited fact or evidence contains. */
  unverifiedNumbers?: string[]
  evalId?: string
  role?: ExplainClaimRole
  trials?: Array<{ trialId: string; path: string }>
}

export type ActionKind = 'skill' | 'docs' | 'eval' | 'judge' | 'reeval' | 'harness'
export type Level = 'high' | 'medium' | 'low'

export type ExplainAction = {
  title: string
  target: string
  kind: ActionKind
  change: string
  expectedEffect: string
  /** An `reeval` command that shows the effect; null when the model's didn't parse as reeval's CLI. */
  verify: string | null
  /** Why the model's verify command was rejected. */
  verifyProblem?: string
  impact: Level
  effort: Level
  cites: string[]
  evalId?: string
  role?: ExplainClaimRole
  trials?: Array<{ trialId: string; path: string }>
}

export type ExplainBody = {
  tldr: string
  whatHappened: ExplainClaim[]
  results: ExplainClaim[]
  why: ExplainClaim[]
  anomalies: ExplainAnomaly[]
  actions: ExplainAction[]
  confidence: { overall: Confidence; why: string }
}

export type ExplainValidation = {
  /** Citations checked, and those that named nothing in the digest. */
  citations: number
  invalid: string[]
  /** Claims, anomalies and actions dropped for a bad citation, invented quote, wrong judge score, or rejected verify. */
  dropped: number
  commands: number
  invalidCommands: string[]
  unverifiedNumbers: number
}

export type ExplainScope = {
  kind: 'run'
  head: string
  /** Resolved once, so a nearer ancestor recorded later doesn't change what this explained. */
  base: string | null
  /** An eval filter (substring of the eval id), or null for every eval. */
  evals: string | null
}

export type Explanation = {
  kind: 'reeval-explain'
  schemaVersion: 3
  scope: ExplainScope
  /** The run the explanation belongs to: the scope's head. */
  anchor: string
  inputs: {
    records: Array<{ runId: string; sha256: string }>
    digestVersion: number
    digestHash: string
  }
  promptVersion: string
  model: string
  resolvedModel: string | null
  route: 'direct' | 'gateway' | 'openrouter' | 'vertex' | 'fake'
  usage: { inputTokens: number | null; outputTokens: number | null }
  latencyMs: number
  createdAt: string
  author: string
  validation: ExplainValidation
  explain: ExplainBody
  /** Short trial ids used in citations, and where each trial is. */
  trials: Record<string, { runId: string; evalSlug: string; trial: string }>
  /** Each cited fact or evidence id, summarized in one line. */
  cited: Record<string, string>
  /**
   * Why the explanation failed; its `explain` is then empty. `reeval explain` treats a cached one
   * as a miss and calls the model again.
   */
  error?: string
}

/**
 * A note on one eval and harness of a run, which the studio shows:
 * `.reeval/explain/<runId>/notes/<eval slug>__<harness slug>.json`.
 */
export type ExplanationNote = {
  kind: 'reeval-explain-note'
  schemaVersion: 3
  runId: string
  evalId: string
  /** The harness id, as in the cell key. */
  harness: string
  model: string
  resolvedModel: string | null
  createdAt: string
  /** The trial ids (`<cell key>#<n>`) the note covers. */
  trials: string[]
  /** Empty when the call failed. */
  text: string
  /** Why the call failed; the run's outcomes don't change. */
  error?: string
  usage: { inputTokens: number | null; outputTokens: number | null }
}

/** One explanation file the studio can show: saved in the run's folder, or in the local cache. */
export type ExplainEntry = { file: string; source: 'saved' | 'cached'; doc: Explanation }
export type ExplainIndex = {
  runId: string
  entries: ExplainEntry[]
  /** The run's notes (`.reeval/explain/<run>/notes/`), by eval and harness; absent when there are none. */
  notes?: ExplanationNote[]
}

/** The newest explanation that wrote a TL;DR, for the studio run header. */
export function pinnedExplanation(entries: readonly ExplainEntry[]): ExplainEntry | undefined {
  return sortExplanations([...entries]).find(
    (e) => e.doc.error === undefined && e.doc.explain.tldr.length > 0,
  )
}

/** Newest first, saved before cached at the same time. */
export function sortExplanations(entries: ExplainEntry[]): ExplainEntry[] {
  return [...entries].sort((a, b) =>
    a.doc.createdAt === b.doc.createdAt
      ? a.source === b.source
        ? 0
        : a.source === 'saved'
          ? -1
          : 1
      : a.doc.createdAt < b.doc.createdAt
        ? 1
        : -1,
  )
}

/** Superseded by a newer prompt or digest version: the studio says so. */
export const isSuperseded = (doc: Explanation) =>
  doc.promptVersion !== EXPLAIN_PROMPT_VERSION || doc.inputs.digestVersion !== DIGEST_VERSION
