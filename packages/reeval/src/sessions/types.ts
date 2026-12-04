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
}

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
