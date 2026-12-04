// Metadata-only SQLite store for `reeval sessions`, built on Node 22's `node:sqlite`.
// Zero runtime dependencies. Never stores prompt text, assistant prose, tool outputs, or file contents.
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { UsageError } from '../errors.ts'
import { ownRequire } from '../root.ts'
import { sessionsDbPath } from './paths.ts'
import type {
  ContextFileKind,
  ContextFileSnapshot,
  ContextSnapshot,
  NormalizedEvent,
  SessionAgentRecord,
  SessionEventType,
  SessionHarness,
  SessionRecord,
  SessionSubagentUsage,
} from './types.ts'

const SESSIONS_DB_SCHEMA_VERSION = '1'
const SQLITE_NODE = '22.16.0'

function nodeAtLeast(version: string, min = SQLITE_NODE): boolean {
  const [a = 0, b = 0, c = 0] = version.replace(/^v/, '').split('.').map(Number)
  const [x = 0, y = 0, z = 0] = min.split('.').map(Number)
  return a !== x ? a > x : b !== y ? b > y : c >= z
}

function loadSqlite(): typeof import('node:sqlite') {
  if (!nodeAtLeast(process.versions.node)) {
    throw new UsageError(
      `reeval sessions needs Node ${SQLITE_NODE} or later for node:sqlite (this is Node ${process.versions.node}).`,
    )
  }
  const emit = process.emitWarning
  // Suppress only Node 22's experimental SQLite notice; other warnings still print.
  process.emitWarning = ((warning: string | Error, ...rest: unknown[]) => {
    const text = typeof warning === 'string' ? warning : warning.message
    if (/SQLite/.test(text)) return
    return (emit as (...args: unknown[]) => void).call(process, warning, ...rest)
  }) as typeof process.emitWarning
  try {
    return ownRequire('node:sqlite')
  } finally {
    process.emitWarning = emit
  }
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS context_snapshots (
  hash TEXT NOT NULL,
  repo_root TEXT NOT NULL,
  git_sha TEXT,
  git_branch TEXT,
  eager_tokens_claude INTEGER NOT NULL,
  eager_tokens_cursor INTEGER NOT NULL,
  lazy_tokens INTEGER NOT NULL,
  file_count INTEGER NOT NULL,
  captured_at TEXT NOT NULL,
  PRIMARY KEY (repo_root, hash)
);

CREATE TABLE IF NOT EXISTS context_files (
  repo_root TEXT NOT NULL,
  snapshot_hash TEXT NOT NULL,
  path TEXT NOT NULL,
  kind TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  lines INTEGER NOT NULL,
  eager_tokens_claude INTEGER NOT NULL,
  eager_tokens_cursor INTEGER NOT NULL,
  lazy_tokens INTEGER NOT NULL,
  always_apply INTEGER,
  globs TEXT,
  skill_name TEXT,
  PRIMARY KEY (repo_root, snapshot_hash, path)
);

CREATE TABLE IF NOT EXISTS sessions (
  session_id TEXT PRIMARY KEY,
  repo_root TEXT NOT NULL,
  worktree_path TEXT,
  harness TEXT NOT NULL,
  model TEXT,
  title TEXT,
  started_at TEXT NOT NULL,
  ended_at TEXT,
  duration_ms INTEGER,
  git_sha TEXT,
  git_branch TEXT,
  turns INTEGER NOT NULL DEFAULT 0,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens INTEGER NOT NULL DEFAULT 0,
  cache_write_tokens INTEGER NOT NULL DEFAULT 0,
  turn1_input_tokens INTEGER,
  cost_usd REAL,
  bundle_hash_start TEXT,
  bundle_hash_end TEXT,
  bundle_modified INTEGER NOT NULL DEFAULT 0,
  eager_tokens INTEGER NOT NULL DEFAULT 0,
  lazy_tokens_available INTEGER NOT NULL DEFAULT 0,
  lazy_tokens_read INTEGER NOT NULL DEFAULT 0,
  tool_calls INTEGER NOT NULL DEFAULT 0,
  tool_errors INTEGER NOT NULL DEFAULT 0,
  pre_compacts INTEGER NOT NULL DEFAULT 0,
  subagent_count INTEGER NOT NULL DEFAULT 0,
  subagent_usage TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL,
  repo_root TEXT NOT NULL,
  seq INTEGER NOT NULL,
  type TEXT NOT NULL,
  ts TEXT NOT NULL,
  turn INTEGER,
  path TEXT,
  tool TEXT,
  command TEXT,
  program TEXT,
  detail TEXT,
  exit_code INTEGER,
  ok INTEGER,
  skill_name TEXT,
  load_reason TEXT,
  line_offset INTEGER,
  line_limit INTEGER,
  est_tokens INTEGER,
  is_lazy_doc INTEGER NOT NULL DEFAULT 0,
  duration_ms INTEGER,
  agent_id TEXT
);

CREATE TABLE IF NOT EXISTS session_agents (
  session_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  repo_root TEXT NOT NULL,
  parent_agent_id TEXT,
  spawn_tool_use_id TEXT,
  agent_type TEXT,
  description TEXT,
  model TEXT,
  depth INTEGER NOT NULL DEFAULT 1,
  background INTEGER NOT NULL DEFAULT 0,
  finished INTEGER NOT NULL DEFAULT 0,
  started_at TEXT,
  ended_at TEXT,
  duration_ms INTEGER,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens INTEGER NOT NULL DEFAULT 0,
  cache_write_tokens INTEGER NOT NULL DEFAULT 0,
  tool_calls INTEGER NOT NULL DEFAULT 0,
  tool_errors INTEGER NOT NULL DEFAULT 0,
  lazy_tokens_read INTEGER NOT NULL DEFAULT 0,
  -- 0 when the harness didn't report the subagent's tokens: its token columns are 0, not counts.
  tokens_reported INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (session_id, agent_id)
);

CREATE INDEX IF NOT EXISTS idx_sessions_repo_started ON sessions (repo_root, started_at);
CREATE INDEX IF NOT EXISTS idx_events_session_seq ON events (session_id, seq);
CREATE INDEX IF NOT EXISTS idx_events_repo_type ON events (repo_root, type);
`

function isSessionsSchemaCurrent(db: DatabaseSync): boolean {
  try {
    const meta = db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get() as
      | { value?: string }
      | undefined
    if (meta?.value !== SESSIONS_DB_SCHEMA_VERSION) return false
  } catch {
    return false
  }
  const hasAll = (table: string, required: readonly string[]) => {
    const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name?: string }>
    return required.every((name) => cols.some((c) => c.name === name))
  }
  return (
    hasAll('sessions', ['title', 'worktree_path', 'subagent_count', 'subagent_usage']) &&
    hasAll('session_agents', ['tokens_reported']) &&
    hasAll('events', ['detail', 'agent_id'])
  )
}

/** Opens (and initializes if needed) the global metadata-only SQLite database. */
export function openSessionsDb(dbPath = sessionsDbPath()): DatabaseSync {
  mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 })
  const { DatabaseSync } = loadSqlite()
  const db = new DatabaseSync(dbPath)
  db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA synchronous = NORMAL;')
  if (isSessionsSchemaCurrent(db)) return db

  // Run schema creation and additive column migrations under an immediate write lock so
  // concurrent hooks opening an older database cannot race on duplicate `ALTER TABLE` statements.
  db.exec('BEGIN IMMEDIATE')
  try {
    db.exec(SCHEMA_SQL)
    const cols = db.prepare('PRAGMA table_info(sessions)').all() as Array<{ name?: string }>
    if (!cols.some((c) => c.name === 'title')) {
      db.exec('ALTER TABLE sessions ADD COLUMN title TEXT')
    }
    if (!cols.some((c) => c.name === 'worktree_path')) {
      db.exec('ALTER TABLE sessions ADD COLUMN worktree_path TEXT')
    }
    if (!cols.some((c) => c.name === 'subagent_count')) {
      db.exec('ALTER TABLE sessions ADD COLUMN subagent_count INTEGER NOT NULL DEFAULT 0')
    }
    if (!cols.some((c) => c.name === 'subagent_usage')) {
      db.exec('ALTER TABLE sessions ADD COLUMN subagent_usage TEXT')
    }
    const agentCols = db.prepare('PRAGMA table_info(session_agents)').all() as Array<{
      name?: string
    }>
    if (!agentCols.some((c) => c.name === 'tokens_reported')) {
      db.exec('ALTER TABLE session_agents ADD COLUMN tokens_reported INTEGER NOT NULL DEFAULT 1')
    }
    const eventCols = db.prepare('PRAGMA table_info(events)').all() as Array<{ name?: string }>
    if (!eventCols.some((c) => c.name === 'detail')) {
      db.exec('ALTER TABLE events ADD COLUMN detail TEXT')
    }
    if (!eventCols.some((c) => c.name === 'agent_id')) {
      db.exec('ALTER TABLE events ADD COLUMN agent_id TEXT')
    }
    db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(
      'schema_version',
      SESSIONS_DB_SCHEMA_VERSION,
    )
    db.exec('COMMIT')
  } catch (error) {
    try {
      db.exec('ROLLBACK')
    } catch {}
    throw error
  }
  return db
}

/** Deduplicates and stores a context snapshot by `(repo_root, hash)`. */
export function saveContextSnapshot(
  db: DatabaseSync,
  snapshot: ContextSnapshot,
  capturedAt = new Date().toISOString(),
): void {
  const existing = db
    .prepare('SELECT 1 FROM context_snapshots WHERE repo_root = ? AND hash = ?')
    .get(snapshot.repoRoot, snapshot.hash)
  if (existing) return

  db.exec('BEGIN IMMEDIATE')
  try {
    db.prepare(
      `INSERT OR IGNORE INTO context_snapshots (
        hash, repo_root, git_sha, git_branch,
        eager_tokens_claude, eager_tokens_cursor, lazy_tokens, file_count, captured_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      snapshot.hash,
      snapshot.repoRoot,
      snapshot.gitSha,
      snapshot.gitBranch,
      snapshot.eagerTokensClaude,
      snapshot.eagerTokensCursor,
      snapshot.lazyTokens,
      snapshot.fileCount,
      capturedAt,
    )

    const insertFile = db.prepare(
      `INSERT OR IGNORE INTO context_files (
        repo_root, snapshot_hash, path, kind, sha256, bytes, lines,
        eager_tokens_claude, eager_tokens_cursor, lazy_tokens,
        always_apply, globs, skill_name
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    for (const file of snapshot.files) {
      insertFile.run(
        snapshot.repoRoot,
        snapshot.hash,
        file.path,
        file.kind,
        file.sha256,
        file.bytes,
        file.lines,
        file.eagerTokensClaude,
        file.eagerTokensCursor,
        file.lazyTokens,
        file.alwaysApply === undefined ? null : file.alwaysApply ? 1 : 0,
        file.globs ? JSON.stringify(file.globs) : null,
        file.skillName ?? null,
      )
    }
    db.exec('COMMIT')
  } catch (error) {
    try {
      db.exec('ROLLBACK')
    } catch {}
    throw error
  }
}

/** Reads the files recorded under a specific `(repo_root, snapshot_hash)`. */
export function readSnapshotFiles(
  db: DatabaseSync,
  repoRoot: string,
  snapshotHash: string,
): ContextFileSnapshot[] {
  const rows = db
    .prepare(
      `SELECT path, kind, sha256, bytes, lines,
              eager_tokens_claude, eager_tokens_cursor, lazy_tokens,
              always_apply, globs, skill_name
       FROM context_files
       WHERE repo_root = ? AND snapshot_hash = ?
       ORDER BY path`,
    )
    .all(repoRoot, snapshotHash) as Array<Record<string, unknown>>

  return rows.map((r) => ({
    path: String(r.path),
    kind: r.kind as ContextFileKind,
    sha256: String(r.sha256),
    bytes: Number(r.bytes),
    lines: Number(r.lines),
    eagerTokensClaude: Number(r.eager_tokens_claude),
    eagerTokensCursor: Number(r.eager_tokens_cursor),
    lazyTokens: Number(r.lazy_tokens),
    ...(r.always_apply !== null ? { alwaysApply: Number(r.always_apply) === 1 } : {}),
    ...(typeof r.globs === 'string' ? { globs: JSON.parse(r.globs) as string[] } : {}),
    ...(typeof r.skill_name === 'string' ? { skillName: r.skill_name } : {}),
  }))
}

/** Returns the most recently captured snapshot hash for `repoRoot`, or null. */
export function readLatestSnapshotHash(db: DatabaseSync, repoRoot: string): string | null {
  const row = db
    .prepare(
      `SELECT hash FROM context_snapshots
       WHERE repo_root = ?
       ORDER BY captured_at DESC
       LIMIT 1`,
    )
    .get(repoRoot) as { hash?: string } | undefined
  return row?.hash ?? null
}

function rowToSession(r: Record<string, unknown>): SessionRecord {
  return {
    sessionId: String(r.session_id),
    repoRoot: String(r.repo_root),
    worktreePath: typeof r.worktree_path === 'string' ? r.worktree_path : null,
    harness: r.harness as SessionHarness,
    model: typeof r.model === 'string' ? r.model : null,
    title: typeof r.title === 'string' ? r.title : null,
    startedAt: String(r.started_at),
    endedAt: typeof r.ended_at === 'string' ? r.ended_at : null,
    durationMs: typeof r.duration_ms === 'number' ? r.duration_ms : null,
    gitSha: typeof r.git_sha === 'string' ? r.git_sha : null,
    gitBranch: typeof r.git_branch === 'string' ? r.git_branch : null,
    turns: Number(r.turns ?? 0),
    inputTokens: Number(r.input_tokens ?? 0),
    outputTokens: Number(r.output_tokens ?? 0),
    cacheReadTokens: Number(r.cache_read_tokens ?? 0),
    cacheWriteTokens: Number(r.cache_write_tokens ?? 0),
    turn1InputTokens: typeof r.turn1_input_tokens === 'number' ? r.turn1_input_tokens : null,
    costUsd: typeof r.cost_usd === 'number' ? r.cost_usd : null,
    bundleHashStart: typeof r.bundle_hash_start === 'string' ? r.bundle_hash_start : null,
    bundleHashEnd: typeof r.bundle_hash_end === 'string' ? r.bundle_hash_end : null,
    bundleModified: Number(r.bundle_modified ?? 0) === 1,
    eagerTokens: Number(r.eager_tokens ?? 0),
    lazyTokensAvailable: Number(r.lazy_tokens_available ?? 0),
    lazyTokensRead: Number(r.lazy_tokens_read ?? 0),
    toolCalls: Number(r.tool_calls ?? 0),
    toolErrors: Number(r.tool_errors ?? 0),
    preCompacts: Number(r.pre_compacts ?? 0),
    subagentCount: Number(r.subagent_count ?? 0),
    subagentUsage: SUBAGENT_USAGES.find((u) => u === r.subagent_usage) ?? null,
    updatedAt: String(r.updated_at),
  }
}

function rowToEvent(r: Record<string, unknown>): NormalizedEvent {
  return {
    type: r.type as SessionEventType,
    ts: String(r.ts),
    ...(typeof r.turn === 'number' ? { turn: r.turn } : {}),
    ...(typeof r.path === 'string' ? { path: r.path } : {}),
    ...(typeof r.tool === 'string' ? { tool: r.tool } : {}),
    ...(typeof r.command === 'string' ? { command: r.command } : {}),
    ...(typeof r.program === 'string' ? { program: r.program } : {}),
    ...(typeof r.detail === 'string' ? { detail: r.detail } : {}),
    ...(r.exit_code !== null && r.exit_code !== undefined ? { exitCode: Number(r.exit_code) } : {}),
    ...(r.ok !== null && r.ok !== undefined ? { ok: Number(r.ok) === 1 } : {}),
    ...(typeof r.skill_name === 'string' ? { skillName: r.skill_name } : {}),
    ...(typeof r.load_reason === 'string' ? { loadReason: r.load_reason } : {}),
    ...(typeof r.line_offset === 'number' ? { lineOffset: r.line_offset } : {}),
    ...(typeof r.line_limit === 'number' ? { lineLimit: r.line_limit } : {}),
    ...(typeof r.est_tokens === 'number' ? { estTokens: r.est_tokens } : {}),
    ...(Number(r.is_lazy_doc ?? 0) === 1 ? { isLazyDoc: true } : {}),
    ...(typeof r.duration_ms === 'number' ? { durationMs: r.duration_ms } : {}),
    ...(typeof r.agent_id === 'string' ? { agentId: r.agent_id } : {}),
  }
}

const optionalString = (v: unknown): string | null => (typeof v === 'string' ? v : null)

const SUBAGENT_USAGES: readonly SessionSubagentUsage[] = ['counted', 'missing', 'unknown']

function rowToAgent(r: Record<string, unknown>): SessionAgentRecord {
  const tokens = (v: unknown) => (Number(r.tokens_reported ?? 1) === 1 ? Number(v ?? 0) : null)
  return {
    sessionId: String(r.session_id),
    agentId: String(r.agent_id),
    parentAgentId: optionalString(r.parent_agent_id),
    spawnToolUseId: optionalString(r.spawn_tool_use_id),
    agentType: optionalString(r.agent_type),
    description: optionalString(r.description),
    model: optionalString(r.model),
    depth: Number(r.depth ?? 1),
    background: Number(r.background ?? 0) === 1,
    finished: Number(r.finished ?? 0) === 1,
    startedAt: optionalString(r.started_at),
    endedAt: optionalString(r.ended_at),
    durationMs: typeof r.duration_ms === 'number' ? r.duration_ms : null,
    inputTokens: tokens(r.input_tokens),
    outputTokens: tokens(r.output_tokens),
    cacheReadTokens: tokens(r.cache_read_tokens),
    cacheWriteTokens: tokens(r.cache_write_tokens),
    toolCalls: Number(r.tool_calls ?? 0),
    toolErrors: Number(r.tool_errors ?? 0),
    lazyTokensRead: Number(r.lazy_tokens_read ?? 0),
  }
}

export function getSession(db: DatabaseSync, sessionId: string): SessionRecord | null {
  const row = db.prepare('SELECT * FROM sessions WHERE session_id = ?').get(sessionId) as
    | Record<string, unknown>
    | undefined
  return row ? rowToSession(row) : null
}

/** Finds a session by exact id or unique prefix within `repoRoot`. */
export function findSessionByIdOrPrefix(
  db: DatabaseSync,
  repoRoot: string,
  ref: string,
): { session: SessionRecord } | { error: string } {
  const exact = db
    .prepare('SELECT * FROM sessions WHERE repo_root = ? AND session_id = ?')
    .get(repoRoot, ref) as Record<string, unknown> | undefined
  if (exact) return { session: rowToSession(exact) }

  const matches = db
    .prepare(
      `SELECT * FROM sessions
       WHERE repo_root = ? AND session_id LIKE ? ESCAPE '\\'
       ORDER BY started_at DESC
       LIMIT 5`,
    )
    .all(repoRoot, `${ref.replace(/[\\%_]/g, '\\$&')}%`) as Array<Record<string, unknown>>

  if (matches.length === 1) return { session: rowToSession(matches[0] as Record<string, unknown>) }
  if (matches.length > 1) {
    const ids = matches.map((m) => String(m.session_id)).join(', ')
    return { error: `Session prefix "${ref}" matches multiple sessions: ${ids}` }
  }
  return { error: `No session matching "${ref}" in ${repoRoot}` }
}

function deleteSessionsInTx(db: DatabaseSync, sessionIds: readonly string[]): void {
  if (!sessionIds.length) return
  const placeholders = sessionIds.map(() => '?').join(', ')
  for (const table of ['events', 'session_agents', 'sessions']) {
    db.prepare(`DELETE FROM ${table} WHERE session_id IN (${placeholders})`).run(...sessionIds)
  }
}

/**
 * Atomically upserts a session and replaces its normalized events (idempotent on re-parse). With
 * `agents`, the session's subagent rows are replaced too; without, they're left as they are. With
 * `deleteOrphanIds`, any listed orphan session rows (and their events/subagents) are removed in the
 * same transaction.
 */
export function upsertSessionWithEvents(
  db: DatabaseSync,
  session: SessionRecord,
  events: readonly NormalizedEvent[],
  agents?: readonly SessionAgentRecord[],
  deleteOrphanIds?: readonly string[],
): void {
  db.exec('BEGIN IMMEDIATE')
  try {
    db.prepare(
      `INSERT INTO sessions (
        session_id, repo_root, worktree_path, harness, model, title, started_at, ended_at, duration_ms,
        git_sha, git_branch, turns,
        input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, turn1_input_tokens,
        cost_usd, bundle_hash_start, bundle_hash_end, bundle_modified,
        eager_tokens, lazy_tokens_available, lazy_tokens_read,
        tool_calls, tool_errors, pre_compacts, subagent_count, subagent_usage, updated_at
      ) VALUES (
        ?, ?, ?, ?, ?, ?, ?, ?, ?,
        ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?,
        ?, ?, ?, ?, ?, ?
      )
      ON CONFLICT(session_id) DO UPDATE SET
        repo_root = excluded.repo_root,
        worktree_path = COALESCE(excluded.worktree_path, sessions.worktree_path),
        harness = excluded.harness,
        model = COALESCE(excluded.model, sessions.model),
        title = COALESCE(sessions.title, excluded.title),
        started_at = COALESCE(sessions.started_at, excluded.started_at),
        ended_at = COALESCE(excluded.ended_at, sessions.ended_at),
        duration_ms = COALESCE(excluded.duration_ms, sessions.duration_ms),
        git_sha = COALESCE(sessions.git_sha, excluded.git_sha),
        git_branch = COALESCE(sessions.git_branch, excluded.git_branch),
        turns = MAX(sessions.turns, excluded.turns),
        input_tokens = excluded.input_tokens,
        output_tokens = excluded.output_tokens,
        cache_read_tokens = excluded.cache_read_tokens,
        cache_write_tokens = excluded.cache_write_tokens,
        turn1_input_tokens = COALESCE(excluded.turn1_input_tokens, sessions.turn1_input_tokens),
        cost_usd = COALESCE(excluded.cost_usd, sessions.cost_usd),
        bundle_hash_start = COALESCE(sessions.bundle_hash_start, excluded.bundle_hash_start),
        bundle_hash_end = COALESCE(excluded.bundle_hash_end, sessions.bundle_hash_end),
        bundle_modified = MAX(sessions.bundle_modified, excluded.bundle_modified),
        eager_tokens = CASE WHEN excluded.eager_tokens > 0 THEN excluded.eager_tokens ELSE sessions.eager_tokens END,
        lazy_tokens_available = CASE WHEN excluded.lazy_tokens_available > 0 THEN excluded.lazy_tokens_available ELSE sessions.lazy_tokens_available END,
        lazy_tokens_read = excluded.lazy_tokens_read,
        tool_calls = excluded.tool_calls,
        tool_errors = excluded.tool_errors,
        pre_compacts = MAX(sessions.pre_compacts, excluded.pre_compacts),
        subagent_count = excluded.subagent_count,
        subagent_usage = excluded.subagent_usage,
        updated_at = excluded.updated_at`,
    ).run(
      session.sessionId,
      session.repoRoot,
      session.worktreePath ?? null,
      session.harness,
      session.model,
      session.title ?? null,
      session.startedAt,
      session.endedAt,
      session.durationMs,
      session.gitSha,
      session.gitBranch,
      session.turns,
      session.inputTokens,
      session.outputTokens,
      session.cacheReadTokens,
      session.cacheWriteTokens,
      session.turn1InputTokens,
      session.costUsd,
      session.bundleHashStart,
      session.bundleHashEnd,
      session.bundleModified ? 1 : 0,
      session.eagerTokens,
      session.lazyTokensAvailable,
      session.lazyTokensRead,
      session.toolCalls,
      session.toolErrors,
      session.preCompacts,
      session.subagentCount ?? 0,
      session.subagentUsage ?? null,
      session.updatedAt,
    )

    db.prepare('DELETE FROM events WHERE session_id = ?').run(session.sessionId)
    const insertEvent = db.prepare(
      `INSERT INTO events (
        session_id, repo_root, seq, type, ts, turn, path, tool, command, program, detail,
        exit_code, ok, skill_name, load_reason, line_offset, line_limit,
        est_tokens, is_lazy_doc, duration_ms, agent_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    for (let i = 0; i < events.length; i++) {
      const e = events[i] as NormalizedEvent
      insertEvent.run(
        session.sessionId,
        session.repoRoot,
        i,
        e.type,
        e.ts,
        e.turn ?? null,
        e.path ?? null,
        e.tool ?? null,
        e.command ?? null,
        e.program ?? null,
        e.detail ?? null,
        e.exitCode ?? null,
        e.ok === undefined || e.ok === null ? null : e.ok ? 1 : 0,
        e.skillName ?? null,
        e.loadReason ?? null,
        e.lineOffset ?? null,
        e.lineLimit ?? null,
        e.estTokens ?? null,
        e.isLazyDoc ? 1 : 0,
        e.durationMs ?? null,
        e.agentId ?? null,
      )
    }
    if (agents) {
      db.prepare('DELETE FROM session_agents WHERE session_id = ?').run(session.sessionId)
      const insertAgent = db.prepare(
        `INSERT INTO session_agents (
          session_id, agent_id, repo_root, parent_agent_id, spawn_tool_use_id, agent_type,
          description, model, depth, background, finished, started_at, ended_at, duration_ms,
          input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
          tool_calls, tool_errors, lazy_tokens_read, tokens_reported
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      for (const a of agents) {
        insertAgent.run(
          session.sessionId,
          a.agentId,
          session.repoRoot,
          a.parentAgentId,
          a.spawnToolUseId,
          a.agentType,
          a.description,
          a.model,
          a.depth,
          a.background ? 1 : 0,
          a.finished ? 1 : 0,
          a.startedAt,
          a.endedAt,
          a.durationMs,
          a.inputTokens ?? 0,
          a.outputTokens ?? 0,
          a.cacheReadTokens ?? 0,
          a.cacheWriteTokens ?? 0,
          a.toolCalls,
          a.toolErrors,
          a.lazyTokensRead,
          a.inputTokens === null ? 0 : 1,
        )
      }
    }
    if (deleteOrphanIds?.length) {
      const orphans = deleteOrphanIds.filter((id) => id !== session.sessionId)
      deleteSessionsInTx(db, orphans)
    }
    db.exec('COMMIT')
  } catch (error) {
    try {
      db.exec('ROLLBACK')
    } catch {}
    throw error
  }
}

/** Atomically removes sessions with their events and subagent rows. */
export function deleteSessions(db: DatabaseSync, sessionIds: readonly string[]): void {
  if (!sessionIds.length) return
  db.exec('BEGIN IMMEDIATE')
  try {
    deleteSessionsInTx(db, sessionIds)
    db.exec('COMMIT')
  } catch (error) {
    try {
      db.exec('ROLLBACK')
    } catch {}
    throw error
  }
}

export function listSessions(
  db: DatabaseSync,
  repoRoot: string,
  options: { sinceIso?: string; harness?: SessionHarness } = {},
): SessionRecord[] {
  const clauses = ['repo_root = ?']
  const params: Array<string> = [repoRoot]
  if (options.sinceIso) {
    clauses.push('started_at >= ?')
    params.push(options.sinceIso)
  }
  if (options.harness) {
    clauses.push('harness = ?')
    params.push(options.harness)
  }
  const rows = db
    .prepare(`SELECT * FROM sessions WHERE ${clauses.join(' AND ')} ORDER BY started_at DESC`)
    .all(...params) as Array<Record<string, unknown>>
  return rows.map(rowToSession)
}

export function listSessionEvents(db: DatabaseSync, sessionId: string): NormalizedEvent[] {
  const rows = db
    .prepare('SELECT * FROM events WHERE session_id = ? ORDER BY seq ASC')
    .all(sessionId) as Array<Record<string, unknown>>
  return rows.map(rowToEvent)
}

export function listEventsForSessions(
  db: DatabaseSync,
  sessionIds: readonly string[],
): Map<string, NormalizedEvent[]> {
  const out = new Map<string, NormalizedEvent[]>()
  for (const id of sessionIds) out.set(id, [])
  if (!sessionIds.length) return out
  const placeholders = sessionIds.map(() => '?').join(', ')
  const rows = db
    .prepare(`SELECT * FROM events WHERE session_id IN (${placeholders}) ORDER BY session_id, seq`)
    .all(...sessionIds) as Array<Record<string, unknown>>
  for (const row of rows) {
    const id = String(row.session_id)
    const list = out.get(id)
    if (list) list.push(rowToEvent(row))
  }
  return out
}

/** The subagents each session spawned, in start order, keyed by session id. */
export function listAgentsForSessions(
  db: DatabaseSync,
  sessionIds: readonly string[],
): Map<string, SessionAgentRecord[]> {
  const out = new Map<string, SessionAgentRecord[]>()
  for (const id of sessionIds) out.set(id, [])
  if (!sessionIds.length) return out
  const placeholders = sessionIds.map(() => '?').join(', ')
  const rows = db
    .prepare(
      `SELECT * FROM session_agents WHERE session_id IN (${placeholders})
       ORDER BY session_id, started_at, agent_id`,
    )
    .all(...sessionIds) as Array<Record<string, unknown>>
  for (const row of rows) {
    out.get(String(row.session_id))?.push(rowToAgent(row))
  }
  return out
}
