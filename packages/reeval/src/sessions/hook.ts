// Fast, fail-open hook ingestion for Claude Code and Cursor.
// Metadata-only: never stores prompt text, assistant responses, tool outputs, or file contents.
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
} from 'node:fs'
import { isAbsolute, join, relative } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import picomatch from 'picomatch'
import {
  getSession,
  listSessionEvents,
  openSessionsDb,
  readSnapshotFiles,
  saveContextSnapshot,
  upsertSessionWithEvents,
} from './db.ts'
import {
  type GitCheckout,
  normalizeSessionPath,
  resolveCheckout,
  SESSIONS_SPECS_RELATIVE,
  sanitizeCommand,
  sanitizeSessionTitle,
  sessionsDbPath,
  sessionsSpoolDir,
  skillNameFromPath,
  summarizeShellProgram,
  summarizeToolDetail,
} from './paths.ts'
import { harnessLazyTokens, snapshotContext, snapshotLazyTokensForHarness } from './snapshot.ts'
import { parseClaudeSubagents } from './subagents.ts'
import { normalizeToolCall, parseTranscriptJsonl } from './transcript.ts'
import type {
  ContextFileSnapshot,
  NormalizedEvent,
  SessionAgentRecord,
  SessionHarness,
  SessionRecord,
  SessionSpec,
} from './types.ts'

const isObj = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v)

const asString = (v: unknown): string | undefined =>
  typeof v === 'string' && v.trim().length > 0 ? v : undefined

const asNumber = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isFinite(v) ? v : undefined

const CURSOR_HOOK_MARKER = 'sessions _hook cursor'

/**
 * Detects when a hook invocation is actually coming from Cursor (including Cursor's
 * `.claude/settings.local.json` compatibility mode), without false-triggering on user
 * env vars like `CURSOR_API_KEY`.
 */
export function isCursorInvocation(
  payload: Record<string, unknown>,
  env: Record<string, string | undefined> = process.env,
): boolean {
  if (
    asString(payload.cursor_version) !== undefined ||
    asString(payload.conversation_id) !== undefined ||
    asString(payload.conversationId) !== undefined ||
    asString(payload.generation_id) !== undefined ||
    asString(payload.generationId) !== undefined ||
    Array.isArray(payload.workspace_roots)
  ) {
    return true
  }
  return Boolean(
    env.CURSOR_VERSION ||
      env.CURSOR_PROJECT_DIR ||
      env.CURSOR_TRANSCRIPT_PATH ||
      env.CURSOR_PLUGIN_ROOT,
  )
}

function hasReevalCursorHooks(repoRoot: string): boolean {
  const file = join(repoRoot, '.cursor', 'hooks.json')
  if (!existsSync(file)) return false
  try {
    return readFileSync(file, 'utf8').includes(CURSOR_HOOK_MARKER)
  } catch {
    return false
  }
}

/** Lightweight zero-dependency reader for `.reeval/specs.json` `bundleGlobs` on the hook path. */
function readHookSpecs(repoRoot: string): SessionSpec[] {
  const file = join(repoRoot, SESSIONS_SPECS_RELATIVE)
  if (!existsSync(file)) return []
  try {
    const raw: unknown = JSON.parse(readFileSync(file, 'utf8'))
    const items = isObj(raw) && Array.isArray(raw.specs) ? raw.specs : [raw]
    const out: SessionSpec[] = []
    for (const item of items) {
      if (!isObj(item) || typeof item.name !== 'string' || !item.name) continue
      const bundleGlobs = Array.isArray(item.bundleGlobs)
        ? item.bundleGlobs.filter((g): g is string => typeof g === 'string' && g.length > 0)
        : undefined
      out.push({ name: item.name, ...(bundleGlobs?.length ? { bundleGlobs } : {}) })
    }
    return out
  } catch {
    return []
  }
}

export type SpoolEntry =
  | { kind: 'event'; event: NormalizedEvent }
  | { kind: 'turn'; ts?: string }
  | { kind: 'turn_end'; ts: string }
  | { kind: 'title'; title: string; ts?: string }
  | { kind: 'worktree'; path: string }
  | { kind: 'tool_call'; ok: boolean }
  | { kind: 'pre_compact' }
  | {
      kind: 'usage'
      model?: string
      input?: number
      output?: number
      cacheRead?: number
      cacheWrite?: number
      costUsd?: number
    }

const IDLE_GAP_MS = 2 * 60_000

/**
 * Computes active agent duration from Cursor spool turn intervals (`beforeSubmitPrompt` -> `stop`),
 * excluding human idle time between prompts. Falls back to an idle-gap-capped event span when
 * explicit turn boundaries are unavailable (e.g. spools captured before `turn_end` markers).
 */
function computeActiveDurationFromSpool(
  spool: readonly SpoolEntry[],
  events: readonly NormalizedEvent[],
): number | null {
  let activeTotal = 0
  let hasIntervals = false
  let turnStartMs: number | null = null
  let turnLastMs: number | null = null

  const closeTurn = (endMs?: number) => {
    const end = endMs ?? turnLastMs
    if (turnStartMs !== null && end !== null && end >= turnStartMs) {
      activeTotal += end - turnStartMs
      hasIntervals = true
    }
    turnStartMs = null
    turnLastMs = null
  }

  for (const entry of spool) {
    if (entry.kind === 'turn') {
      closeTurn()
      const ms = entry.ts ? Date.parse(entry.ts) : Number.NaN
      turnStartMs = Number.isFinite(ms) ? ms : null
      turnLastMs = turnStartMs
    } else if (entry.kind === 'event') {
      const ms = Date.parse(entry.event.ts)
      if (!Number.isFinite(ms)) continue
      if (turnStartMs === null) turnStartMs = ms
      turnLastMs = Math.max(turnLastMs ?? ms, ms)
    } else if (entry.kind === 'turn_end') {
      const ms = Date.parse(entry.ts)
      closeTurn(Number.isFinite(ms) ? ms : undefined)
    }
  }
  closeTurn()
  if (hasIntervals && activeTotal > 0) return activeTotal

  // Fallback for spools without turn timestamps: sum consecutive event deltas <= IDLE_GAP_MS,
  // preserving explicit long tool durations (e.g. a 3-minute test run) across larger gaps.
  const timed = events
    .map((e) => ({ ms: Date.parse(e.ts), dur: e.durationMs ?? 0 }))
    .filter((x) => Number.isFinite(x.ms))
    .sort((a, b) => a.ms - b.ms)
  if (timed.length < 2) return null

  let capped = 0
  for (let i = 1; i < timed.length; i++) {
    const delta =
      (timed[i] as { ms: number; dur: number }).ms -
      (timed[i - 1] as { ms: number; dur: number }).ms
    const toolDur = (timed[i] as { ms: number; dur: number }).dur
    if (delta <= IDLE_GAP_MS) {
      capped += Math.max(0, delta)
    } else if (toolDur > 0) {
      capped += Math.min(delta, toolDur)
    }
  }
  return capped > 0 ? capped : null
}

function spoolPath(repoRoot: string, harness: SessionHarness, sessionId: string): string {
  const safe = sessionId.replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 128)
  return join(sessionsSpoolDir(repoRoot), `${harness}_${safe}.jsonl`)
}

function appendSpool(
  repoRoot: string,
  harness: SessionHarness,
  sessionId: string,
  entry: SpoolEntry,
): void {
  const dir = sessionsSpoolDir(repoRoot)
  mkdirSync(dir, { recursive: true })
  appendFileSync(spoolPath(repoRoot, harness, sessionId), `${JSON.stringify(entry)}\n`, 'utf8')
}

export function readSpoolFile(file: string): SpoolEntry[] {
  if (!existsSync(file)) return []
  const out: SpoolEntry[] = []
  try {
    const raw = readFileSync(file, 'utf8')
    for (const line of raw.split('\n')) {
      const trimmed = line.trim()
      if (!trimmed) continue
      try {
        const parsed = JSON.parse(trimmed)
        if (isObj(parsed) && typeof parsed.kind === 'string') {
          out.push(parsed as SpoolEntry)
        }
      } catch {}
    }
  } catch {}
  return out
}

function readSpool(repoRoot: string, harness: SessionHarness, sessionId: string): SpoolEntry[] {
  return readSpoolFile(spoolPath(repoRoot, harness, sessionId))
}

function deleteSpool(repoRoot: string, harness: SessionHarness, sessionId: string): void {
  try {
    rmSync(spoolPath(repoRoot, harness, sessionId), { force: true })
  } catch {}
}

/** Scales estimated tokens for a file read by `lineLimit / file.lines` when bounded. */
/** Whether `dir` is `root` or inside it. */
function isWithin(root: string, dir: string): boolean {
  const rel = relative(root, dir)
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

function attributeReadTokens(
  events: NormalizedEvent[],
  snapshotFiles: readonly ContextFileSnapshot[],
  harness: SessionHarness,
): {
  events: NormalizedEvent[]
  lazyTokensRead: number
  /** The part of `lazyTokensRead` each subagent read, by agent id. */
  lazyTokensReadByAgent: Map<string, number>
} {
  const byPath = new Map(snapshotFiles.map((f) => [f.path, f]))
  let lazyTokensRead = 0
  const lazyTokensReadByAgent = new Map<string, number>()
  const enriched = events.map((e) => {
    if (e.type !== 'file_read' || !e.path) return e
    const file = byPath.get(e.path)
    if (!file) return e
    const lazy = harnessLazyTokens(file, harness)
    const eager = harness === 'cursor' ? file.eagerTokensCursor : file.eagerTokensClaude
    const baseTokens = lazy > 0 ? lazy : eager || file.eagerTokensCursor || file.eagerTokensClaude
    let estTokens: number
    if (e.lineLimit !== undefined && file.lines > 0) {
      const fraction = Math.min(1, Math.max(0.01, e.lineLimit / file.lines))
      estTokens = Math.max(1, Math.round(baseTokens * fraction))
    } else if (e.estTokens !== undefined && e.estTokens > 0) {
      // Preserve partial read token estimate from tool metadata (e.g. Cursor `content_length`),
      // capped at the file's full token estimate.
      estTokens = Math.min(e.estTokens, Math.max(1, baseTokens))
    } else {
      estTokens = Math.max(1, Math.round(baseTokens))
    }
    const isLazyDoc = lazy > 0
    // Per-turn prompt attachments and always-applied rules are not agent lazy reads.
    if (isLazyDoc && e.loadReason !== 'frontmatter_always_apply' && e.loadReason !== 'attachment') {
      lazyTokensRead += estTokens
      if (e.agentId) {
        lazyTokensReadByAgent.set(
          e.agentId,
          (lazyTokensReadByAgent.get(e.agentId) ?? 0) + estTokens,
        )
      }
    }
    return {
      ...e,
      estTokens,
      ...(isLazyDoc ? { isLazyDoc: true } : {}),
    }
  })
  return { events: enriched, lazyTokensRead, lazyTokensReadByAgent }
}

/** Simulates Cursor `.cursor/rules/*.mdc` frontmatter `alwaysApply` and `globs` loads. */
function simulateCursorRuleLoads(
  snapshotFiles: readonly ContextFileSnapshot[],
  touchedPaths: readonly string[],
  ts: string,
): NormalizedEvent[] {
  const events: NormalizedEvent[] = []
  for (const file of snapshotFiles) {
    if (file.kind !== 'rules') continue
    if (!file.path.startsWith('.cursor/rules/') && file.path !== '.cursorrules') continue
    if (file.alwaysApply) {
      events.push({
        type: 'file_read',
        ts,
        path: file.path,
        loadReason: 'frontmatter_always_apply',
        estTokens: file.eagerTokensCursor,
      })
      continue
    }
    if (file.globs?.length && touchedPaths.length > 0) {
      const matchers = file.globs.map((g) => picomatch(g, { dot: true }))
      if (touchedPaths.some((p) => matchers.some((m) => m(p)))) {
        events.push({
          type: 'file_read',
          ts,
          path: file.path,
          loadReason: 'frontmatter_glob_match',
          estTokens: file.lazyTokens,
          isLazyDoc: true,
        })
      }
    }
  }
  return events
}

function resolvePayloadCwd(
  payload: Record<string, unknown>,
  fallbackCwd: string,
  env: Record<string, string | undefined>,
): string {
  const direct = asString(payload.cwd)
  if (direct) return direct
  if (Array.isArray(payload.workspace_roots)) {
    const first = asString(payload.workspace_roots[0])
    if (first) return first
  }
  return asString(env.CURSOR_PROJECT_DIR) ?? asString(env.CLAUDE_PROJECT_DIR) ?? fallbackCwd
}

function resolveSessionId(payload: Record<string, unknown>): string | null {
  return (
    asString(payload.session_id) ??
    asString(payload.sessionId) ??
    asString(payload.conversation_id) ??
    asString(payload.conversationId) ??
    null
  )
}

function resolveEventName(payload: Record<string, unknown>, cliEvent?: string): string {
  return (
    cliEvent ??
    asString(payload.hook_event_name) ??
    asString(payload.event) ??
    asString(payload.hookEventName) ??
    ''
  )
}

function parseToolInput(raw: unknown): Record<string, unknown> {
  if (isObj(raw)) return raw
  if (typeof raw === 'string') {
    let text = raw.trim()
    for (let depth = 0; depth < 2 && text.length > 0; depth++) {
      try {
        const parsed: unknown = JSON.parse(text)
        if (isObj(parsed)) return parsed
        if (typeof parsed === 'string') {
          text = parsed.trim()
          continue
        }
      } catch {
        break
      }
      break
    }
  }
  return {}
}

/**
 * Extracts only numeric exit code / error boolean from Cursor's `tool_output` JSON;
 * never retains stdout, stderr, or tool output text.
 */
function extractToolOutputMeta(payload: Record<string, unknown>): {
  exitCode?: number
  failed?: boolean
  contentLength?: number
} {
  let exitCode = asNumber(payload.exit_code) ?? asNumber(payload.exitCode)
  let failed: boolean | undefined
  let contentLength: number | undefined
  const rawOutput = payload.tool_output ?? payload.toolOutput
  let parsed: Record<string, unknown> | null = null
  if (isObj(rawOutput)) {
    parsed = rawOutput
  } else if (typeof rawOutput === 'string' && rawOutput.trim().startsWith('{')) {
    try {
      const obj: unknown = JSON.parse(rawOutput)
      if (isObj(obj)) parsed = obj
    } catch {}
  }
  if (parsed) {
    if (exitCode === undefined) {
      exitCode = asNumber(parsed.exitCode) ?? asNumber(parsed.exit_code)
    }
    if (parsed.isError === true || parsed.is_error === true) failed = true
    const cl = asNumber(parsed.content_length) ?? asNumber(parsed.contentLength)
    if (cl !== undefined && cl > 0) contentLength = cl
  }
  if (exitCode !== undefined && exitCode !== 0) failed = true
  return {
    ...(exitCode !== undefined ? { exitCode } : {}),
    ...(failed !== undefined ? { failed } : {}),
    ...(contentLength !== undefined ? { contentLength } : {}),
  }
}

function parseUsagePayload(payload: Record<string, unknown>): {
  model?: string
  input?: number
  output?: number
  cacheRead?: number
  cacheWrite?: number
  costUsd?: number
} {
  const usage = isObj(payload.usage)
    ? payload.usage
    : isObj(payload.token_usage)
      ? payload.token_usage
      : undefined
  const model = asString(payload.model) ?? (usage ? asString(usage.model) : undefined)
  if (!usage) return model ? { model } : {}
  const input =
    asNumber(usage.input_tokens) ?? asNumber(usage.inputTokens) ?? asNumber(usage.prompt_tokens)
  const output =
    asNumber(usage.output_tokens) ??
    asNumber(usage.outputTokens) ??
    asNumber(usage.completion_tokens)
  const cacheRead =
    asNumber(usage.cache_read_tokens) ??
    asNumber(usage.cache_read_input_tokens) ??
    asNumber(usage.cached_tokens)
  const cacheWrite =
    asNumber(usage.cache_write_tokens) ?? asNumber(usage.cache_creation_input_tokens)
  const costUsd =
    asNumber(usage.cost_usd) ?? asNumber(payload.cost_usd) ?? asNumber(payload.total_cost_usd)
  return {
    ...(model ? { model } : {}),
    ...(input !== undefined ? { input } : {}),
    ...(output !== undefined ? { output } : {}),
    ...(cacheRead !== undefined ? { cacheRead } : {}),
    ...(cacheWrite !== undefined ? { cacheWrite } : {}),
    ...(costUsd !== undefined ? { costUsd } : {}),
  }
}

export type HookOptions = {
  cwd?: string
  dbPath?: string
  now?: () => string
  env?: Record<string, string | undefined>
}

/**
 * Ingests one Claude Code or Cursor hook event from parsed JSON payload.
 * Never throws when called from `runHookFailOpen`; unit tests can call `ingestHookPayload` directly.
 */
export function ingestHookPayload(
  harness: SessionHarness,
  rawPayload: unknown,
  cliEvent?: string,
  options: HookOptions = {},
): void {
  if (!isObj(rawPayload)) return
  const sessionId = resolveSessionId(rawPayload)
  if (!sessionId) return

  const eventName = resolveEventName(rawPayload, cliEvent)
  if (!eventName) return

  const env = options.env ?? process.env
  const ts =
    asString(rawPayload.timestamp) ??
    asString(rawPayload.ts) ??
    options.now?.() ??
    new Date().toISOString()
  const cwd = resolvePayloadCwd(rawPayload, options.cwd ?? process.cwd(), env)
  const checkout = resolveCheckout(cwd)
  const { worktreeRoot, repoRoot } = checkout
  const dbPath = options.dbPath ?? sessionsDbPath(env)

  let effectiveHarness: SessionHarness = harness
  if (harness === 'claude-code' && isCursorInvocation(rawPayload, env)) {
    // Cursor runs `.claude/settings.local.json` in Claude compatibility mode alongside
    // `.cursor/hooks.json`. Skip the duplicate when Cursor hooks are installed; otherwise
    // reclassify as `'cursor'` so Cursor's eager/lazy rules and payload parser apply.
    if (hasReevalCursorHooks(worktreeRoot) || hasReevalCursorHooks(repoRoot)) return
    effectiveHarness = 'cursor'
  }

  if (effectiveHarness === 'claude-code') {
    ingestClaudeCode(checkout, dbPath, sessionId, eventName, rawPayload, ts)
  } else {
    ingestCursor(checkout, dbPath, sessionId, eventName, rawPayload, ts)
  }
}

function readSpecsForCheckout(worktreeRoot: string, repoRoot: string): SessionSpec[] {
  const local = readHookSpecs(worktreeRoot)
  if (local.length > 0 || worktreeRoot === repoRoot) return local
  return readHookSpecs(repoRoot)
}

function ingestClaudeCode(
  checkout: GitCheckout,
  dbPath: string,
  sessionId: string,
  eventName: string,
  payload: Record<string, unknown>,
  ts: string,
): void {
  const { repoRoot, worktreeRoot } = checkout
  const lower = eventName.toLowerCase()

  // Fast spool-only path for UserPromptSubmit (captures scrubbed 1-line title + turn marker).
  if (lower === 'userpromptsubmit') {
    if (worktreeRoot !== repoRoot) {
      appendSpool(repoRoot, 'claude-code', sessionId, { kind: 'worktree', path: worktreeRoot })
    }
    appendSpool(repoRoot, 'claude-code', sessionId, { kind: 'turn', ts })
    const rawPrompt =
      asString(payload.prompt) ?? asString(payload.user_prompt) ?? asString(payload.message)
    if (rawPrompt) {
      const title = sanitizeSessionTitle(rawPrompt)
      if (title) {
        appendSpool(repoRoot, 'claude-code', sessionId, { kind: 'title', title, ts })
      }
    }
    return
  }

  // Fast spool-only path for InstructionsLoaded (no SQLite open).
  if (lower === 'instructionsloaded') {
    const rawPath = asString(payload.file_path) ?? asString(payload.path)
    if (!rawPath) return
    const path = normalizeSessionPath(worktreeRoot, rawPath)
    if (!path) return
    const loadReason =
      asString(payload.load_reason) ?? asString(payload.reason) ?? 'instructions_loaded'
    const skillName = skillNameFromPath(path)
    appendSpool(repoRoot, 'claude-code', sessionId, {
      kind: 'event',
      event: {
        type: 'file_read',
        ts,
        path,
        loadReason,
        ...(skillName ? { skillName } : {}),
      },
    })
    return
  }

  const specs = readSpecsForCheckout(worktreeRoot, repoRoot)
  const db = openSessionsDb(dbPath)
  try {
    const existing = getSession(db, sessionId)
    // Never let a Claude Code compatibility hook overwrite an existing Cursor session.
    if (existing?.harness === 'cursor') return

    if (lower === 'sessionstart') {
      const snap = snapshotContext(checkout, specs)
      saveContextSnapshot(db, snap, ts)
      const session: SessionRecord = {
        sessionId,
        repoRoot,
        worktreePath: existing?.worktreePath ?? worktreeRoot,
        harness: 'claude-code',
        model: asString(payload.model) ?? existing?.model ?? null,
        title: existing?.title ?? null,
        startedAt: existing?.startedAt ?? ts,
        endedAt: existing?.endedAt ?? null,
        durationMs: existing?.durationMs ?? null,
        gitSha: snap.gitSha,
        gitBranch: snap.gitBranch,
        turns: existing?.turns ?? 0,
        inputTokens: existing?.inputTokens ?? 0,
        outputTokens: existing?.outputTokens ?? 0,
        cacheReadTokens: existing?.cacheReadTokens ?? 0,
        cacheWriteTokens: existing?.cacheWriteTokens ?? 0,
        turn1InputTokens: existing?.turn1InputTokens ?? null,
        costUsd: existing?.costUsd ?? null,
        bundleHashStart: existing?.bundleHashStart ?? snap.hash,
        bundleHashEnd: existing?.bundleHashEnd ?? null,
        bundleModified: existing?.bundleModified ?? false,
        eagerTokens: snap.eagerTokensClaude,
        lazyTokensAvailable: snapshotLazyTokensForHarness(snap.files, 'claude-code'),
        lazyTokensRead: existing?.lazyTokensRead ?? 0,
        toolCalls: existing?.toolCalls ?? 0,
        toolErrors: existing?.toolErrors ?? 0,
        preCompacts: existing?.preCompacts ?? 0,
        subagentCount: existing?.subagentCount ?? 0,
        updatedAt: ts,
      }
      upsertSessionWithEvents(db, session, [{ type: 'session_start', ts }])
      return
    }

    // A subagent finishing re-reads the session the same way `Stop` does, so a background
    // subagent that outlives its turn is still recorded.
    if (lower === 'stop' || lower === 'subagentstop' || lower === 'sessionend') {
      // Keep the parent session's canonical repo and worktree when a subagent hook fires from a
      // nested git repository (such as `.agents/`) or another worktree.
      const sessionRepoRoot = existing?.repoRoot ?? repoRoot
      const sessionWorktreeRoot = existing?.worktreePath ?? worktreeRoot
      const sessionCheckout =
        sessionRepoRoot === repoRoot && sessionWorktreeRoot === worktreeRoot
          ? checkout
          : existsSync(sessionWorktreeRoot)
            ? resolveCheckout(sessionWorktreeRoot)
            : checkout
      const sessionSpecs =
        sessionRepoRoot === repoRoot && sessionWorktreeRoot === worktreeRoot
          ? specs
          : readSpecsForCheckout(sessionWorktreeRoot, sessionRepoRoot)

      let startHash = existing?.bundleHashStart ?? null
      let eagerTokens = existing?.eagerTokens ?? 0
      let lazyTokensAvailable = existing?.lazyTokensAvailable ?? 0
      let gitSha = existing?.gitSha ?? null
      let gitBranch = existing?.gitBranch ?? null

      if (!startHash) {
        const snap = snapshotContext(sessionCheckout, sessionSpecs)
        saveContextSnapshot(db, snap, ts)
        startHash = snap.hash
        eagerTokens = snap.eagerTokensClaude
        lazyTokensAvailable = snapshotLazyTokensForHarness(snap.files, 'claude-code')
        gitSha = snap.gitSha
        gitBranch = snap.gitBranch
      }

      let endHash = existing?.bundleHashEnd ?? null
      let bundleModified = existing?.bundleModified ?? false
      if (lower === 'sessionend') {
        const endSnap = snapshotContext(sessionCheckout, sessionSpecs)
        saveContextSnapshot(db, endSnap, ts)
        endHash = endSnap.hash
        bundleModified = startHash !== null && endHash !== startHash
      }

      const transcriptPath = asString(payload.transcript_path) ?? ''
      const parsed = parseTranscriptJsonl(transcriptPath, sessionWorktreeRoot)
      // A subagent working anywhere inside the session's checkout, including a nested repository
      // such as a mounted `.agents/`, reports paths against the session's checkout. Only one that
      // ran outside it (another worktree) resolves its own.
      const rootByCwd = new Map<string, string>()
      const rootForCwd = (dir: string): string => {
        let root = rootByCwd.get(dir)
        if (root === undefined) {
          let realDir: string | null = null
          try {
            if (existsSync(dir)) realDir = realpathSync(dir)
          } catch {}
          root =
            !realDir || isWithin(sessionWorktreeRoot, realDir)
              ? sessionWorktreeRoot
              : resolveCheckout(realDir).worktreeRoot
          rootByCwd.set(dir, root)
        }
        return root
      }
      const subagents = parseClaudeSubagents(
        transcriptPath,
        sessionWorktreeRoot,
        parsed.spawns,
        rootForCwd,
      )
      const spool = readSpool(sessionRepoRoot, 'claude-code', sessionId)
      const spooledEvents = spool.flatMap((entry) => (entry.kind === 'event' ? [entry.event] : []))
      const spoolTitle =
        spool.find(
          (entry): entry is Extract<SpoolEntry, { kind: 'title' }> => entry.kind === 'title',
        )?.title ?? null

      const snapshotFiles = startHash ? readSnapshotFiles(db, sessionRepoRoot, startHash) : []
      const subagentEvents = subagents.flatMap((sub) => sub.events)
      const bodyEvents = [...spooledEvents, ...parsed.events, ...subagentEvents]
      const orderedBody =
        subagentEvents.length > 0
          ? bodyEvents
              .map((ev, idx) => {
                const ms = Date.parse(ev.ts)
                return { ev, idx, ms: Number.isFinite(ms) ? ms : Number.POSITIVE_INFINITY }
              })
              .sort((a, b) => a.ms - b.ms || a.idx - b.idx)
              .map((x) => x.ev)
          : bodyEvents
      const combined: NormalizedEvent[] = [
        { type: 'session_start', ts: existing?.startedAt ?? ts },
        ...orderedBody,
        ...(lower === 'sessionend' ? [{ type: 'session_end' as const, ts }] : []),
      ]
      const { events, lazyTokensRead, lazyTokensReadByAgent } = attributeReadTokens(
        combined,
        snapshotFiles,
        'claude-code',
      )
      const agents: SessionAgentRecord[] = subagents.map((sub) => ({
        ...sub.agent,
        sessionId,
        lazyTokensRead: lazyTokensReadByAgent.get(sub.agent.agentId) ?? 0,
      }))
      const sumAgents = (pick: (a: SessionAgentRecord) => number) =>
        agents.reduce((acc, a) => acc + pick(a), 0)

      const startedAt = existing?.startedAt ?? ts
      const endedAt = lower === 'sessionend' ? ts : (existing?.endedAt ?? null)
      const wallDurationMs =
        endedAt !== null
          ? Math.max(0, Date.parse(endedAt) - Date.parse(startedAt))
          : Math.max(0, Date.parse(ts) - Date.parse(startedAt))
      // Prefer active per-turn duration from the transcript when available so human idle gaps
      // between follow-up prompts do not distort session duration.
      const durationMs =
        parsed.activeDurationMs !== null && parsed.activeDurationMs > 0
          ? parsed.activeDurationMs
          : Number.isFinite(wallDurationMs)
            ? wallDurationMs
            : 0

      const session: SessionRecord = {
        sessionId,
        repoRoot: sessionRepoRoot,
        worktreePath: sessionWorktreeRoot,
        harness: 'claude-code',
        model: parsed.model ?? asString(payload.model) ?? existing?.model ?? null,
        title: existing?.title ?? spoolTitle ?? parsed.title ?? null,
        startedAt,
        endedAt,
        durationMs: Number.isFinite(durationMs) ? durationMs : null,
        gitSha,
        gitBranch,
        turns: Math.max(parsed.turns, existing?.turns ?? 0),
        inputTokens: parsed.inputTokens + sumAgents((a) => a.inputTokens),
        outputTokens: parsed.outputTokens + sumAgents((a) => a.outputTokens),
        cacheReadTokens: parsed.cacheReadTokens + sumAgents((a) => a.cacheReadTokens),
        cacheWriteTokens: parsed.cacheWriteTokens + sumAgents((a) => a.cacheWriteTokens),
        turn1InputTokens: parsed.turn1InputTokens ?? existing?.turn1InputTokens ?? null,
        costUsd: parsed.costUsd ?? existing?.costUsd ?? null,
        bundleHashStart: startHash,
        bundleHashEnd: endHash,
        bundleModified,
        eagerTokens,
        lazyTokensAvailable,
        lazyTokensRead,
        toolCalls: parsed.toolCalls + sumAgents((a) => a.toolCalls),
        toolErrors: parsed.toolErrors + sumAgents((a) => a.toolErrors),
        preCompacts: existing?.preCompacts ?? 0,
        subagentCount: agents.length,
        updatedAt: ts,
      }
      upsertSessionWithEvents(db, session, events, agents)
      if (lower === 'sessionend') deleteSpool(sessionRepoRoot, 'claude-code', sessionId)
    }
  } finally {
    db.close()
  }
}

function ingestCursor(
  checkout: GitCheckout,
  dbPath: string,
  sessionId: string,
  eventName: string,
  payload: Record<string, unknown>,
  ts: string,
): void {
  const { repoRoot, worktreeRoot } = checkout
  const lower = eventName.toLowerCase()

  // Fast spool-only paths for mid-turn Cursor hooks (zero SQLite open, <30ms).
  if (lower === 'beforesubmitprompt') {
    if (worktreeRoot !== repoRoot) {
      appendSpool(repoRoot, 'cursor', sessionId, { kind: 'worktree', path: worktreeRoot })
    }
    appendSpool(repoRoot, 'cursor', sessionId, { kind: 'turn', ts })
    const rawPrompt =
      asString(payload.prompt) ?? asString(payload.user_prompt) ?? asString(payload.text)
    if (rawPrompt) {
      const title = sanitizeSessionTitle(rawPrompt)
      if (title) {
        appendSpool(repoRoot, 'cursor', sessionId, { kind: 'title', title, ts })
      }
    }
    const model = asString(payload.model)
    if (model) appendSpool(repoRoot, 'cursor', sessionId, { kind: 'usage', model })
    // Record only attachment file paths (metadata), never raw prompt text.
    const attachments = Array.isArray(payload.attachments) ? payload.attachments : []
    for (const att of attachments) {
      if (!isObj(att)) continue
      const rawPath = asString(att.filePath) ?? asString(att.file_path) ?? asString(att.path)
      if (!rawPath) continue
      const path = normalizeSessionPath(worktreeRoot, rawPath)
      if (!path) continue
      const skillName = skillNameFromPath(path)
      appendSpool(repoRoot, 'cursor', sessionId, {
        kind: 'event',
        event: {
          type: 'file_read',
          ts,
          path,
          loadReason: 'attachment',
          ...(skillName ? { skillName } : {}),
        },
      })
    }
    return
  }

  if (lower === 'posttooluse' || lower === 'posttoolusefailure') {
    const outMeta = extractToolOutputMeta(payload)
    const ok = lower === 'posttooluse' && outMeta.failed !== true
    appendSpool(repoRoot, 'cursor', sessionId, { kind: 'tool_call', ok })
    const tool = asString(payload.tool_name) ?? asString(payload.toolName) ?? asString(payload.tool)
    if (!tool) return
    const input = parseToolInput(
      payload.tool_input ??
        payload.toolInput ??
        payload.input ??
        payload.arguments ??
        payload.args ??
        payload.parameters,
    )
    const durationMs = asNumber(payload.duration_ms) ?? asNumber(payload.duration)
    const normalized = normalizeToolCall({
      tool,
      input,
      repoRoot: worktreeRoot,
      ts,
      ok,
      ...(outMeta.exitCode !== undefined ? { exitCode: outMeta.exitCode } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
    })
    for (const event of normalized) {
      const enriched =
        event.type === 'file_read' &&
        event.lineLimit === undefined &&
        outMeta.contentLength !== undefined
          ? { ...event, estTokens: Math.max(1, Math.ceil(outMeta.contentLength / 4)) }
          : event
      appendSpool(repoRoot, 'cursor', sessionId, { kind: 'event', event: enriched })
    }
    return
  }

  if (lower === 'aftershellexecution') {
    const rawCmd = asString(payload.command) ?? asString(payload.cmd)
    if (!rawCmd) return
    const outMeta = extractToolOutputMeta(payload)
    const ok = outMeta.failed !== true
    const durationMs = asNumber(payload.duration_ms) ?? asNumber(payload.duration)
    const command = sanitizeCommand(rawCmd)
    const program = summarizeShellProgram(command)
    appendSpool(repoRoot, 'cursor', sessionId, {
      kind: 'event',
      event: {
        type: 'shell_exec',
        ts,
        tool: 'afterShellExecution',
        command,
        program,
        ok,
        ...(outMeta.exitCode !== undefined ? { exitCode: outMeta.exitCode } : {}),
        ...(durationMs !== undefined ? { durationMs } : {}),
      },
    })
    return
  }

  if (lower === 'aftermcpexecution') {
    const toolName = asString(payload.tool_name) ?? asString(payload.toolName)
    if (!toolName) return
    const server = asString(payload.mcp_server_name) ?? asString(payload.server)
    const durationMs = asNumber(payload.duration_ms) ?? asNumber(payload.duration)
    const label = server ? `MCP:${server}:${toolName}` : `MCP:${toolName}`
    const input = parseToolInput(
      payload.tool_input ??
        payload.toolInput ??
        payload.input ??
        payload.arguments ??
        payload.args ??
        payload.parameters,
    )
    const detail = summarizeToolDetail(toolName, input, worktreeRoot)
    appendSpool(repoRoot, 'cursor', sessionId, {
      kind: 'event',
      event: {
        type: 'tool_call',
        ts,
        tool: label,
        ok: true,
        ...(detail ? { detail } : {}),
        ...(durationMs !== undefined ? { durationMs } : {}),
      },
    })
    return
  }

  if (lower === 'afterfileedit') {
    const rawPath =
      asString(payload.file_path) ?? asString(payload.filePath) ?? asString(payload.path)
    if (!rawPath) return
    const path = normalizeSessionPath(worktreeRoot, rawPath)
    if (!path) return
    appendSpool(repoRoot, 'cursor', sessionId, {
      kind: 'event',
      event: {
        type: 'file_edit',
        ts,
        path,
        tool: 'afterFileEdit',
        ok: true,
      },
    })
    return
  }

  if (lower === 'precompact') {
    appendSpool(repoRoot, 'cursor', sessionId, { kind: 'pre_compact' })
    return
  }

  const specs = readSpecsForCheckout(worktreeRoot, repoRoot)
  const db = openSessionsDb(dbPath)
  try {
    if (lower === 'sessionstart') {
      const snap = snapshotContext(checkout, specs)
      saveContextSnapshot(db, snap, ts)
      const existing = getSession(db, sessionId)
      const alwaysApplyEvents = simulateCursorRuleLoads(snap.files, [], ts)
      const session: SessionRecord = {
        sessionId,
        repoRoot,
        worktreePath: existing?.worktreePath ?? worktreeRoot,
        harness: 'cursor',
        model: asString(payload.model) ?? existing?.model ?? null,
        title: existing?.title ?? null,
        startedAt: existing?.startedAt ?? ts,
        endedAt: existing?.endedAt ?? null,
        durationMs: existing?.durationMs ?? null,
        gitSha: snap.gitSha,
        gitBranch: snap.gitBranch,
        turns: existing?.turns ?? 0,
        inputTokens: existing?.inputTokens ?? 0,
        outputTokens: existing?.outputTokens ?? 0,
        cacheReadTokens: existing?.cacheReadTokens ?? 0,
        cacheWriteTokens: existing?.cacheWriteTokens ?? 0,
        turn1InputTokens: existing?.turn1InputTokens ?? null,
        costUsd: existing?.costUsd ?? null,
        bundleHashStart: existing?.bundleHashStart ?? snap.hash,
        bundleHashEnd: existing?.bundleHashEnd ?? null,
        bundleModified: existing?.bundleModified ?? false,
        eagerTokens: snap.eagerTokensCursor,
        lazyTokensAvailable: snapshotLazyTokensForHarness(snap.files, 'cursor'),
        lazyTokensRead: existing?.lazyTokensRead ?? 0,
        toolCalls: existing?.toolCalls ?? 0,
        toolErrors: existing?.toolErrors ?? 0,
        preCompacts: existing?.preCompacts ?? 0,
        updatedAt: ts,
      }
      upsertSessionWithEvents(db, session, [{ type: 'session_start', ts }, ...alwaysApplyEvents])
      return
    }

    if (lower === 'stop' || lower === 'sessionend') {
      if (lower === 'stop') {
        appendSpool(repoRoot, 'cursor', sessionId, { kind: 'turn_end', ts })
      }
      const usageDelta = parseUsagePayload(payload)
      if (
        usageDelta.input !== undefined ||
        usageDelta.output !== undefined ||
        usageDelta.cacheRead !== undefined ||
        usageDelta.cacheWrite !== undefined ||
        usageDelta.model !== undefined
      ) {
        appendSpool(repoRoot, 'cursor', sessionId, { kind: 'usage', ...usageDelta })
      }
      const spool = readSpool(repoRoot, 'cursor', sessionId)
      materializeCursorSession(db, repoRoot, worktreeRoot, sessionId, spool, {
        specs,
        ts,
        isEnd: lower === 'sessionend',
        payload,
        checkout,
      })
      if (lower === 'sessionend') deleteSpool(repoRoot, 'cursor', sessionId)
    }
  } finally {
    db.close()
  }
}

function eventDedupKey(e: NormalizedEvent): string {
  return `${e.type}|${e.ts}|${e.tool ?? ''}|${e.path ?? ''}|${e.command ?? ''}|${e.detail ?? ''}|${e.loadReason ?? ''}`
}

/**
 * Computes active duration across ordered events, splitting segments at `session_end` markers
 * (so human pauses between resumed turns are excluded) and capping intra-turn gaps at `IDLE_GAP_MS`
 * while preserving explicit long tool durations.
 */
function computeActiveDurationFromEvents(events: readonly NormalizedEvent[]): number | null {
  let total = 0
  let hasSegment = false
  let segStartMs: number | null = null
  let prevMs: number | null = null
  let segActive = 0

  const flushSegment = () => {
    if (segStartMs !== null && segActive > 0) {
      total += segActive
      hasSegment = true
    }
    segStartMs = null
    prevMs = null
    segActive = 0
  }

  for (const e of events) {
    // Ignore simulated frontmatter rule loads placed at `startedAt`.
    if (
      e.type === 'file_read' &&
      (e.loadReason === 'frontmatter_always_apply' || e.loadReason === 'frontmatter_glob_match')
    ) {
      continue
    }
    const ms = Date.parse(e.ts)
    if (!Number.isFinite(ms)) continue
    if (e.type === 'turn_start' && segStartMs !== null && ((e.turn ?? 0) > 1 || segActive > 0)) {
      flushSegment()
    }
    if (segStartMs === null) {
      segStartMs = ms
      prevMs = ms
    } else if (prevMs !== null) {
      const delta = Math.max(0, ms - prevMs)
      const toolDur = e.durationMs ?? 0
      if (delta <= IDLE_GAP_MS) {
        segActive += delta
      } else if (toolDur > 0) {
        segActive += Math.min(delta, toolDur)
      }
      prevMs = Math.max(prevMs, ms)
    }
    if (e.type === 'session_end') {
      flushSegment()
    }
  }
  flushSegment()
  return hasSegment ? total : null
}

function materializeCursorSession(
  db: DatabaseSync,
  repoRoot: string,
  worktreeRoot: string,
  sessionId: string,
  spool: readonly SpoolEntry[],
  options: {
    specs: readonly SessionSpec[]
    ts: string
    isEnd: boolean
    payload?: Record<string, unknown>
    /** The hook event's resolved checkout, reused when the snapshot is taken in its worktree. */
    checkout?: GitCheckout
  },
): void {
  const { specs, ts, isEnd, payload, checkout } = options
  const existing = getSession(db, sessionId)
  const spoolWorktree =
    spool.find(
      (entry): entry is Extract<SpoolEntry, { kind: 'worktree' }> => entry.kind === 'worktree',
    )?.path ?? null
  const effectiveWorktree = existing?.worktreePath ?? spoolWorktree ?? worktreeRoot
  const snapshotDir = existsSync(effectiveWorktree) ? effectiveWorktree : repoRoot
  const snapshotTarget = checkout?.worktreeRoot === snapshotDir ? checkout : snapshotDir

  let startHash = existing?.bundleHashStart ?? null
  let eagerTokens = 0
  let lazyTokensAvailable = 0
  let gitSha = existing?.gitSha ?? null
  let gitBranch = existing?.gitBranch ?? null

  if (!startHash) {
    const snap = snapshotContext(snapshotTarget, specs)
    saveContextSnapshot(db, snap, ts)
    startHash = snap.hash
    eagerTokens = snap.eagerTokensCursor
    lazyTokensAvailable = snapshotLazyTokensForHarness(snap.files, 'cursor')
    gitSha = snap.gitSha
    gitBranch = snap.gitBranch
  } else {
    // Always derive Cursor eager/lazy tokens from the snapshot so prior rows can never retain
    // Claude Code's eager/lazy classification.
    const files = readSnapshotFiles(db, repoRoot, startHash)
    eagerTokens = files.reduce((acc, f) => acc + f.eagerTokensCursor, 0)
    lazyTokensAvailable = snapshotLazyTokensForHarness(files, 'cursor')
  }

  let endHash = existing?.bundleHashEnd ?? null
  let bundleModified = existing?.bundleModified ?? false
  if (isEnd) {
    const endSnap = snapshotContext(snapshotTarget, specs)
    saveContextSnapshot(db, endSnap, ts)
    endHash = endSnap.hash
    bundleModified = startHash !== null && endHash !== startHash
  }

  const transcriptPath = payload ? (asString(payload.transcript_path) ?? '') : ''
  const parsed = transcriptPath ? parseTranscriptJsonl(transcriptPath, snapshotDir) : null

  // Preserve events from prior ended turns when a Cursor session is resumed (`--resume`) after a
  // previous `sessionEnd` deleted the earlier spool.
  const prevPersisted = existing
    ? listSessionEvents(db, sessionId).filter(
        (e) =>
          e.type !== 'session_start' &&
          !(
            e.type === 'file_read' &&
            (e.loadReason === 'frontmatter_always_apply' ||
              e.loadReason === 'frontmatter_glob_match')
          ),
      )
    : []
  const prevHasEndedTurn = prevPersisted.some((e) => e.type === 'session_end')
  const prevMaxTurn = prevPersisted.reduce(
    (max, e) => Math.max(max, e.turn ?? 0),
    prevPersisted.filter((e) => e.type === 'session_end').length,
  )

  let spoolTurns = 0
  let spoolToolCalls = 0
  let spoolToolErrors = 0
  let preCompacts = 0
  let inputTokens = 0
  let outputTokens = 0
  let cacheReadTokens = 0
  let cacheWriteTokens = 0
  let turn1InputTokens: number | null = existing?.turn1InputTokens ?? null
  let costSum = 0
  let hasCost = false
  let model = existing?.model ?? (payload ? asString(payload.model) : undefined) ?? null
  let spoolTitle: string | null = null
  const spoolEvents: NormalizedEvent[] = []
  let currentTurn = prevHasEndedTurn ? prevMaxTurn : 0

  for (const entry of spool) {
    if (entry.kind === 'turn') {
      spoolTurns++
      currentTurn++
      if (entry.ts) {
        spoolEvents.push({ type: 'turn_start', ts: entry.ts, turn: currentTurn })
      }
    } else if (entry.kind === 'title') {
      if (spoolTitle === null) spoolTitle = entry.title
    } else if (entry.kind === 'pre_compact') preCompacts++
    else if (entry.kind === 'tool_call') {
      spoolToolCalls++
      if (!entry.ok) spoolToolErrors++
    } else if (entry.kind === 'event') {
      if (prevHasEndedTurn && currentTurn === prevMaxTurn) {
        currentTurn = prevMaxTurn + 1
        spoolEvents.push({ type: 'turn_start', ts: entry.event.ts, turn: currentTurn })
      } else if (currentTurn === 0) {
        currentTurn = 1
      }
      spoolEvents.push({ ...entry.event, turn: entry.event.turn ?? currentTurn })
    } else if (entry.kind === 'usage') {
      if (entry.model) model = entry.model
      const inp = entry.input ?? 0
      const cr = entry.cacheRead ?? 0
      const cw = entry.cacheWrite ?? 0
      inputTokens += inp
      outputTokens += entry.output ?? 0
      cacheReadTokens += cr
      cacheWriteTokens += cw
      if (turn1InputTokens === null && inp + cr + cw > 0) {
        turn1InputTokens = inp + cr + cw
      }
      if (entry.costUsd !== undefined && entry.costUsd > 0) {
        costSum += entry.costUsd
        hasCost = true
      }
    }
  }

  const incomingEvents = spoolEvents.length > 0 ? spoolEvents : (parsed?.events ?? [])
  const rawMerged: NormalizedEvent[] = prevHasEndedTurn ? [...prevPersisted] : []
  const seenKeys = new Set(rawMerged.map(eventDedupKey))
  for (const e of incomingEvents) {
    const key = eventDedupKey(e)
    if (seenKeys.has(key)) continue
    seenKeys.add(key)
    rawMerged.push(e)
  }

  const mergedToolEvents = dedupeCursorEvents(rawMerged)
  const realToolEvents = mergedToolEvents.filter(
    (e) =>
      e.type !== 'session_end' &&
      e.type !== 'session_start' &&
      e.type !== 'turn_start' &&
      !(e.type === 'file_read' && e.loadReason === 'attachment') &&
      !(e.type === 'skill_load' && e.loadReason === 'skill_file_read'),
  )
  const effectiveToolCalls =
    realToolEvents.length > 0
      ? realToolEvents.length
      : spoolToolCalls > 0
        ? spoolToolCalls
        : (parsed?.toolCalls ?? 0)
  const effectiveToolErrors =
    realToolEvents.length > 0
      ? realToolEvents.filter(
          (e) =>
            e.ok === false || (e.exitCode !== undefined && e.exitCode !== null && e.exitCode !== 0),
        ).length
      : spoolToolCalls > 0
        ? spoolToolErrors
        : (parsed?.toolErrors ?? 0)

  const touchedPaths = [
    ...new Set(
      mergedToolEvents
        .filter((e) => (e.type === 'file_read' || e.type === 'file_edit') && e.path)
        .map((e) => e.path as string),
    ),
  ]
  const snapshotFiles = startHash ? readSnapshotFiles(db, repoRoot, startHash) : []
  const eventTimestamps = mergedToolEvents
    .map((e) => Date.parse(e.ts))
    .filter((t) => Number.isFinite(t))
  const earliestEventTs =
    eventTimestamps.length > 0 ? new Date(Math.min(...eventTimestamps)).toISOString() : ts
  const startedAt = existing?.startedAt ?? earliestEventTs

  const simulatedRules = simulateCursorRuleLoads(snapshotFiles, touchedPaths, startedAt)

  const lastIsEnd = mergedToolEvents.at(-1)?.type === 'session_end'
  const combined: NormalizedEvent[] = [
    { type: 'session_start', ts: startedAt },
    ...simulatedRules,
    ...mergedToolEvents,
    ...(isEnd && !lastIsEnd ? [{ type: 'session_end' as const, ts }] : []),
  ]
  const { events, lazyTokensRead } = attributeReadTokens(combined, snapshotFiles, 'cursor')

  const endedAt = isEnd ? ts : (existing?.endedAt ?? null)
  const wallDurationMs =
    endedAt !== null
      ? Math.max(0, Date.parse(endedAt) - Date.parse(startedAt))
      : Math.max(0, Date.parse(ts) - Date.parse(startedAt))
  // Prefer explicit spool turn intervals (`beforeSubmitPrompt` -> `stop`) when present,
  // otherwise segmented active event duration (excluding pauses between resumed turns and
  // CLI startup time before `sessionStart`).
  const hasExplicitSpoolTurns =
    spool.some((e) => e.kind === 'turn') && spool.some((e) => e.kind === 'turn_end')
  const activeSpoolDurationMs =
    hasExplicitSpoolTurns && !prevHasEndedTurn
      ? computeActiveDurationFromSpool(spool, mergedToolEvents)
      : null
  const activeEventDurationMs = computeActiveDurationFromEvents(events)
  const activeTranscriptDurationMs = parsed?.activeDurationMs ?? null
  const payloadDurationMs = payload ? asNumber(payload.duration_ms) : undefined
  const durationMs =
    activeSpoolDurationMs !== null && activeSpoolDurationMs > 0
      ? activeSpoolDurationMs
      : activeEventDurationMs !== null && activeEventDurationMs > 0
        ? activeEventDurationMs
        : activeTranscriptDurationMs !== null && activeTranscriptDurationMs > 0
          ? activeTranscriptDurationMs
          : payloadDurationMs !== undefined && payloadDurationMs >= 0
            ? payloadDurationMs
            : Math.max(
                existing?.durationMs ?? 0,
                Number.isFinite(wallDurationMs) ? wallDurationMs : 0,
              )

  const finalInput = inputTokens > 0 ? inputTokens : (parsed?.inputTokens ?? 0)
  const finalOutput = outputTokens > 0 ? outputTokens : (parsed?.outputTokens ?? 0)
  const finalCacheRead = cacheReadTokens > 0 ? cacheReadTokens : (parsed?.cacheReadTokens ?? 0)
  const finalCacheWrite = cacheWriteTokens > 0 ? cacheWriteTokens : (parsed?.cacheWriteTokens ?? 0)
  const endedTurnCount = events.filter((e) => e.type === 'session_end').length

  const session: SessionRecord = {
    sessionId,
    repoRoot,
    worktreePath: effectiveWorktree,
    harness: 'cursor',
    model: model ?? parsed?.model ?? null,
    title: existing?.title ?? spoolTitle ?? parsed?.title ?? null,
    startedAt,
    endedAt,
    durationMs: Number.isFinite(durationMs) ? durationMs : null,
    gitSha,
    gitBranch,
    turns: Math.max(
      spoolTurns,
      parsed?.turns ?? 0,
      endedTurnCount,
      existing?.turns ?? 0,
      realToolEvents.length > 0 || isEnd ? 1 : 0,
    ),
    inputTokens: finalInput,
    outputTokens: finalOutput,
    cacheReadTokens: finalCacheRead,
    cacheWriteTokens: finalCacheWrite,
    turn1InputTokens: turn1InputTokens ?? parsed?.turn1InputTokens ?? null,
    costUsd: hasCost
      ? Math.round(costSum * 1e6) / 1e6
      : (parsed?.costUsd ?? existing?.costUsd ?? null),
    bundleHashStart: startHash,
    bundleHashEnd: endHash,
    bundleModified,
    eagerTokens,
    lazyTokensAvailable,
    lazyTokensRead,
    toolCalls: effectiveToolCalls,
    toolErrors: effectiveToolErrors,
    preCompacts,
    updatedAt: ts,
  }
  upsertSessionWithEvents(db, session, events)
}

export type LiveSpoolFile = {
  harness: SessionHarness
  sessionId: string
  file: string
  mtimeMs: number
  entries: SpoolEntry[]
}

/** Lists all non-empty spool files currently in `.reeval/sessions-spool/` for real-time views. */
export function listLiveSpools(repoRoot: string): LiveSpoolFile[] {
  const dir = sessionsSpoolDir(repoRoot)
  if (!existsSync(dir)) return []
  let names: string[]
  try {
    names = readdirSync(dir)
  } catch {
    return []
  }
  const out: LiveSpoolFile[] = []
  for (const name of names) {
    const match = /^(cursor|claude-code)_(.+)\.jsonl$/.exec(name)
    if (!match?.[1] || !match[2]) continue
    const file = join(dir, name)
    try {
      const st = statSync(file)
      if (!st.isFile() || st.size === 0) continue
      const entries = readSpoolFile(file)
      if (!entries.length) continue
      out.push({
        harness: match[1] as SessionHarness,
        sessionId: match[2],
        file,
        mtimeMs: st.mtimeMs,
        entries,
      })
    } catch {}
  }
  return out.sort((a, b) => b.mtimeMs - a.mtimeMs)
}

/**
 * Flushes any pending spool files (e.g. active Cursor sessions or sessions interrupted before
 * `sessionEnd`) into SQLite without deleting the spools, so `reeval sessions` and `to-eval` stay current.
 */
export function drainPendingSpools(repoRoot: string, dbPath = sessionsDbPath()): void {
  const cursorSpools = listLiveSpools(repoRoot).filter((s) => s.harness === 'cursor')
  if (!cursorSpools.length) return

  const specs = readHookSpecs(repoRoot)
  const db = openSessionsDb(dbPath)
  try {
    for (const item of cursorSpools) {
      const spool = item.entries
      if (!spool.length) continue
      const existing = getSession(db, item.sessionId)
      const spoolToolCalls = spool.filter((e) => e.kind === 'tool_call').length
      const existingUpdatedMs = existing ? Date.parse(existing.updatedAt) : Number.NaN
      if (
        existing &&
        existing.harness === 'cursor' &&
        Number.isFinite(existingUpdatedMs) &&
        existingUpdatedMs >= item.mtimeMs &&
        existing.toolCalls >= spoolToolCalls
      ) {
        continue
      }
      const ts = new Date(item.mtimeMs).toISOString()
      materializeCursorSession(db, repoRoot, repoRoot, item.sessionId, spool, {
        specs,
        ts,
        isEnd: false,
      })
    }
  } finally {
    db.close()
  }
}

const CURSOR_DEDUP_WINDOW_MS = 5_000

/**
 * Drops duplicate secondary Cursor hook events (`afterFileEdit`, `afterShellExecution`) when a
 * primary `postToolUse` event for the same file edit or shell command occurs within 5 seconds
 * (in either order — Cursor often fires `afterFileEdit` slightly before `postToolUse`).
 */
export function dedupeCursorEvents(events: readonly NormalizedEvent[]): NormalizedEvent[] {
  const isNearPrimary = (candidate: NormalizedEvent, idx: number): boolean => {
    const cMs = Date.parse(candidate.ts)
    for (let i = 0; i < events.length; i++) {
      if (i === idx) continue
      const other = events[i] as NormalizedEvent
      const oMs = Date.parse(other.ts)
      if (
        Number.isFinite(cMs) &&
        Number.isFinite(oMs) &&
        Math.abs(oMs - cMs) > CURSOR_DEDUP_WINDOW_MS
      ) {
        continue
      }
      if (
        candidate.type === 'file_edit' &&
        candidate.tool === 'afterFileEdit' &&
        other.type === 'file_edit' &&
        other.tool !== 'afterFileEdit' &&
        other.path === candidate.path
      ) {
        return true
      }
      if (
        candidate.type === 'shell_exec' &&
        candidate.tool === 'afterShellExecution' &&
        other.type === 'shell_exec' &&
        other.tool !== 'afterShellExecution' &&
        other.command === candidate.command
      ) {
        return true
      }
    }
    return false
  }

  return events.filter((e, i) => {
    if (e.tool === 'afterFileEdit' || e.tool === 'afterShellExecution') {
      return !isNearPrimary(e, i)
    }
    return true
  })
}

/** Reads stdin with a short cap so a hook never hangs waiting on an open pipe. */
export async function readStdinBounded(timeoutMs = 1500): Promise<string> {
  if (process.stdin.isTTY) return ''
  return new Promise<string>((resolve) => {
    const chunks: Buffer[] = []
    let settled = false
    const done = () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      process.stdin.removeAllListeners('data')
      process.stdin.removeAllListeners('end')
      process.stdin.removeAllListeners('error')
      resolve(Buffer.concat(chunks).toString('utf8'))
    }
    const timer = setTimeout(done, timeoutMs)
    timer.unref()
    process.stdin.on('data', (chunk: Buffer | string) => {
      chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk)
    })
    process.stdin.on('end', done)
    process.stdin.on('error', done)
    process.stdin.resume()
  })
}

/** Fail-open hook runner: parses stdin JSON, ingests metadata, swallows all errors, always exits 0. */
export async function runHookFailOpen(
  harnessArg: string | undefined,
  eventArg?: string,
): Promise<number> {
  try {
    if (harnessArg !== 'claude-code' && harnessArg !== 'cursor') return 0
    const raw = (await readStdinBounded()).trim()
    if (!raw) return 0
    const payload: unknown = JSON.parse(raw)
    ingestHookPayload(harnessArg, payload, eventArg)
  } catch {
    // Always fail open: never block or fail the agent.
  }
  return 0
}
