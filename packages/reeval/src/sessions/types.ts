// Metadata-only types for `reeval sessions`: interactive Claude Code and Cursor telemetry.
// No prompt text, assistant prose, tool output, or source file contents are represented here.

export type SessionHarness = 'claude-code' | 'cursor'

export const SESSION_HARNESSES: readonly SessionHarness[] = ['claude-code', 'cursor']

export const isSessionHarness = (value: string): value is SessionHarness =>
  value === 'claude-code' || value === 'cursor'

export type SessionEventType =
  | 'session_start'
  | 'turn_start'
  | 'file_read'
  | 'file_edit'
  | 'shell_exec'
  | 'skill_load'
  | 'tool_call'
  | 'session_end'

export type ContextFileKind = 'rules' | 'skill' | 'mcp' | 'spec_doc' | 'doc'

/** Metadata for one scanned context file; never holds file contents. */
export type ContextFileSnapshot = {
  path: string
  kind: ContextFileKind
  sha256: string
  bytes: number
  lines: number
  eagerTokensClaude: number
  eagerTokensCursor: number
  lazyTokens: number
  /** Cursor `.mdc` frontmatter `alwaysApply` boolean, when present. */
  alwaysApply?: boolean
  /** Cursor `.mdc` frontmatter `globs`, when present. */
  globs?: string[]
  /** Skill directory name when `kind === 'skill'`. */
  skillName?: string
}

/** Content-addressed metadata snapshot of a repo's context assets at session start or end. */
export type ContextSnapshot = {
  hash: string
  repoRoot: string
  gitSha: string | null
  gitBranch: string | null
  eagerTokensClaude: number
  eagerTokensCursor: number
  lazyTokens: number
  fileCount: number
  files: ContextFileSnapshot[]
}

/** One normalized metadata-only session event stored in SQLite. */
export type NormalizedEvent = {
  type: SessionEventType
  ts: string
  turn?: number
  path?: string
  tool?: string
  /** Redacted, clipped shell command line (for `shell_exec` only). */
  command?: string
  /** Normalized primary program/script (e.g. `pnpm lint`, `yarn test:e2e`). */
  program?: string
  /** Redacted, clipped short argument summary for non-file/shell tools (e.g. Grep pattern/path). */
  detail?: string
  exitCode?: number | null
  ok?: boolean | null
  skillName?: string
  loadReason?: string
  lineOffset?: number
  lineLimit?: number
  estTokens?: number
  isLazyDoc?: boolean
  durationMs?: number
  /** The subagent that produced the event; absent for the session's main agent. */
  agentId?: string
}

/**
 * One subagent a session's agent spawned (Claude Code's Agent/Task tool, a nested subagent, or a
 * workflow agent). Its tokens, tool calls and events also count toward the session's totals.
 */
export type SessionAgentRecord = {
  sessionId: string
  agentId: string
  /** The subagent that spawned this one; null when the session's main agent did. */
  parentAgentId: string | null
  /** The spawning tool call's id (Claude Code `toolUseId`); null for workflow agents. */
  spawnToolUseId: string | null
  /** e.g. `general-purpose`, `Explore`, a custom agent's name, or `workflow-subagent`. */
  agentType: string | null
  /** The spawn's short task label, secret-scrubbed and clipped like a session title. */
  description: string | null
  model: string | null
  /** 1 for a subagent the main agent spawned, 2 for one a subagent spawned, and so on. */
  depth: number
  /** Started in the background, so it can outlive the turn that spawned it. */
  background: boolean
  /** The harness marked it finished; false while it is still running or after it was stopped. */
  finished: boolean
  startedAt: string | null
  endedAt: string | null
  durationMs: number | null
  /**
   * The subagent's tokens, null when its harness didn't report them (a Cursor subagent whose
   * `subagentStop` sent none), never 0 in their place.
   */
  inputTokens: number | null
  outputTokens: number | null
  cacheReadTokens: number | null
  cacheWriteTokens: number | null
  toolCalls: number
  toolErrors: number
  lazyTokensRead: number
}

/**
 * Whether a session's tokens and cost count its subagents: `counted`, every one's;
 * `missing`, some subagent's usage wasn't reported (Cursor reports it nowhere today), so the
 * totals are a lower bound and the session used more than they say; `unknown`, the harness
 * doesn't say.
 */
export type SessionSubagentUsage = 'counted' | 'missing' | 'unknown'

/** One row in the `sessions` table. */
export type SessionRecord = {
  sessionId: string
  repoRoot: string
  /** Actual worktree/checkout root where the session ran (differs from `repoRoot` in linked worktrees). */
  worktreePath?: string | null
  harness: SessionHarness
  model: string | null
  /** Short single-line, secret-scrubbed thread title from first user prompt (or null). */
  title?: string | null
  startedAt: string
  endedAt: string | null
  durationMs: number | null
  gitSha: string | null
  gitBranch: string | null
  turns: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  turn1InputTokens: number | null
  costUsd: number | null
  bundleHashStart: string | null
  bundleHashEnd: string | null
  bundleModified: boolean
  eagerTokens: number
  lazyTokensAvailable: number
  lazyTokensRead: number
  toolCalls: number
  toolErrors: number
  preCompacts: number
  /** Subagents the session spawned (see {@link SessionAgentRecord}); 0 when it spawned none. */
  subagentCount?: number
  /** Whether `inputTokens` … `costUsd` count those subagents; null when it spawned none. */
  subagentUsage?: SessionSubagentUsage | null
  updatedAt: string
}

/** Path-to-slice rule in a telemetry spec, evaluated in declared precedence order. */
export type SessionSpecSlice = {
  name: string
  globs: string[]
  /** Commands required when a session reaches validation or commit (omission checks). */
  requiredCommands?: string[]
  /** Commands that should not run on this slice (commission checks). */
  unnecessaryCommands?: string[]
}

/** Optional telemetry spec (`.reeval/specs.json` or `--spec <path>`). */
export type SessionSpec = {
  name: string
  /** Globs for lazy doc bundles (e.g. `['okf-bundle/**\/*.md']`). */
  bundleGlobs?: string[]
  /** Ordered path-to-slice rules; first matching slice wins. */
  slices?: SessionSpecSlice[]
  /** Commands forbidden across all slices (commission checks). */
  forbiddenCommands?: string[]
  /** Optional alert thresholds for remarks. */
  thresholds?: {
    wrongValidationPct?: number
    oversizedReadTokens?: number
    contextTokensDeltaPct?: number
  }
}
