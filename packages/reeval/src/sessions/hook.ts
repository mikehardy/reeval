// Fast, fail-open hook ingestion for Claude Code and Cursor.
// Metadata-only: never stores prompt text, assistant responses, tool outputs, or file contents.
import {
  appendFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { dirname, isAbsolute, join, relative } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import picomatch from 'picomatch'
import {
  getSession,
  listAgentsForSessions,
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
  safeRealpath,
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
  SessionSubagentUsage,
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
      /** Cursor `subagentStart`, spooled in the root session's spool. */
      kind: 'subagent_start'
      ts: string
      /** The spawning Task call's id, which `subagent_stop` and the child's link carry too. */
      subagentId: string
      /** The conversation that spawned it: the root session or another subagent. */
      spawnerId: string
      agentType?: string
      model?: string
    }
  | {
      /** Cursor `subagentStop`, spooled in the root session's spool. */
      kind: 'subagent_stop'
      ts: string
      subagentId: string
      spawnerId: string
      /** The subagent's own conversation id, which its tool events are tagged with. */
      childId?: string
      status?: string
      durationMs?: number
      /** Secret-scrubbed, clipped like a session title. */
      description?: string
      input?: number
      output?: number
      cacheRead?: number
      cacheWrite?: number
      costUsd?: number
    }
  | {
      kind: 'usage'
      model?: string
      input?: number
      output?: number
      cacheRead?: number
      cacheWrite?: number
      costUsd?: number
    }
  | {
      /**
       * Main-agent usage and total cost persisted before a resumed turn or late `subagentStop`
       * started a new spool, so re-materializing across `stop` and `sessionEnd` stays idempotent.
       */
      kind: 'prior_usage'
      input: number
      output: number
      cacheRead: number
      cacheWrite: number
      costUsd: number | null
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

const safeSpoolId = (id: string) => id.replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 128)

function spoolPath(repoRoot: string, harness: SessionHarness, sessionId: string): string {
  return join(sessionsSpoolDir(repoRoot), `${harness}_${safeSpoolId(sessionId)}.jsonl`)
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

// A Cursor subagent is its own conversation, and only its tool hooks fire (never `sessionStart`,
// `stop` or `sessionEnd`). Each carries `parent_agent_id`, the conversation that spawned it, so
// each hook process records that child-to-parent link as a file here, and every later process
// follows the links to the root conversation and files the event in the root's spool.
const CURSOR_LINKS_DIR = 'cursor-links'
const MAX_CURSOR_LINK_HOPS = 32
const MAX_CURSOR_AGENT_TYPE_CHARS = 64

type CursorLink = { child: string; parent: string; toolCallId?: string }

const cursorLinkPath = (repoRoot: string, childId: string) =>
  join(sessionsSpoolDir(repoRoot), CURSOR_LINKS_DIR, `${safeSpoolId(childId)}.json`)

function parseCursorLink(raw: string): CursorLink | null {
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!isObj(parsed)) return null
    const child = asString(parsed.child)
    const parent = asString(parsed.parent)
    if (!child || !parent) return null
    const toolCallId = asString(parsed.toolCallId)
    return { child, parent, ...(toolCallId ? { toolCallId } : {}) }
  } catch {
    return null
  }
}

function readCursorLink(repoRoot: string, childId: string): CursorLink | null {
  try {
    return parseCursorLink(readFileSync(cursorLinkPath(repoRoot, childId), 'utf8'))
  } catch {
    return null
  }
}

/** Every recorded link in the checkout's spool directory, by child id. */
function readCursorLinks(repoRoot: string): Map<string, CursorLink> {
  const dir = join(sessionsSpoolDir(repoRoot), CURSOR_LINKS_DIR)
  const links = new Map<string, CursorLink>()
  let names: string[]
  try {
    names = readdirSync(dir)
  } catch {
    return links
  }
  for (const name of names) {
    if (!name.endsWith('.json')) continue
    try {
      const link = parseCursorLink(readFileSync(join(dir, name), 'utf8'))
      if (link) links.set(link.child, link)
    } catch {}
  }
  return links
}

/** `id`, then its parent, and so on up to the root conversation, stopping at a cycle. */
function cursorAncestry(id: string, parentOf: (child: string) => string | undefined): string[] {
  const chain = [id]
  const seen = new Set(chain)
  let current = id
  while (chain.length <= MAX_CURSOR_LINK_HOPS) {
    const parent = parentOf(current)
    if (!parent || seen.has(parent)) break
    chain.push(parent)
    seen.add(parent)
    current = parent
  }
  return chain
}

/**
 * Records `childId`'s parent atomically via temp file + link/rename so concurrent hook readers
 * never see a partial file. The first parent wins (later hooks for the same parent can backfill a
 * missing `toolCallId`), and a link that would close a cycle is dropped.
 */
function recordCursorLink(
  repoRoot: string,
  childId: string,
  parentId: string,
  toolCallId: string | undefined,
): void {
  if (childId === parentId) return
  const file = cursorLinkPath(repoRoot, childId)
  const existing = readCursorLink(repoRoot, childId)
  if (existing) {
    if (existing.parent !== parentId || existing.toolCallId || !toolCallId) return
  } else if (
    cursorAncestry(parentId, (c) => readCursorLink(repoRoot, c)?.parent).includes(childId)
  ) {
    return
  }
  const link: CursorLink = {
    child: childId,
    parent: parentId,
    ...(toolCallId ? { toolCallId } : {}),
  }
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 10)}.tmp`
  try {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(tmp, JSON.stringify(link), 'utf8')
    if (existing) {
      renameSync(tmp, file)
    } else {
      try {
        linkSync(tmp, file)
      } catch (error) {
        if ((error as { code?: string }).code === 'EEXIST') return
        if (!existsSync(file)) renameSync(tmp, file)
      }
    }
  } catch {
  } finally {
    try {
      rmSync(tmp, { force: true })
    } catch {}
  }
}

/** The subagents whose links lead to `rootId`, at any depth. */
function cursorDescendants(rootId: string, links: ReadonlyMap<string, CursorLink>): string[] {
  const parentOf = (c: string) => links.get(c)?.parent
  return [...links.keys()].filter(
    (child) => child !== rootId && cursorAncestry(child, parentOf).at(-1) === rootId,
  )
}

function spoolEntryTs(entry: SpoolEntry): number | undefined {
  const ts =
    entry.kind === 'event'
      ? entry.event.ts
      : 'ts' in entry && typeof entry.ts === 'string'
        ? entry.ts
        : undefined
  const ms = ts ? Date.parse(ts) : Number.NaN
  return Number.isFinite(ms) ? ms : undefined
}

/** Interleaves `extra` into `base` by timestamp, keeping each list's own order. */
function mergeSpoolsByTime(base: SpoolEntry[], extra: SpoolEntry[]): SpoolEntry[] {
  const keyed = (list: SpoolEntry[]) => {
    let last = Number.NEGATIVE_INFINITY
    return list.map((entry) => {
      last = spoolEntryTs(entry) ?? last
      return { entry, key: last }
    })
  }
  const a = keyed(base)
  const b = keyed(extra)
  const out: SpoolEntry[] = []
  let i = 0
  let j = 0
  while (i < a.length || j < b.length) {
    const nextA = a[i]
    const nextB = b[j]
    if (nextB && (!nextA || nextB.key < nextA.key)) {
      out.push(nextB.entry)
      j++
    } else if (nextA) {
      out.push(nextA.entry)
      i++
    }
  }
  return out
}

/**
 * A Cursor session's spool with its subagents' work. A subagent whose first hooks fired before
 * its link was recorded (a nested subagent's link arrives with its parent's first finished tool
 * call) has a spool of its own; those entries merge in by time, tagged with that subagent's id.
 */
function readCursorSessionSpool(
  repoRoot: string,
  sessionId: string,
): { entries: SpoolEntry[]; links: Map<string, CursorLink>; descendants: string[] } {
  const links = readCursorLinks(repoRoot)
  const descendants = cursorDescendants(sessionId, links)
  let entries = readSpool(repoRoot, 'cursor', sessionId)
  for (const child of descendants) {
    const own = readSpool(repoRoot, 'cursor', child)
    if (!own.length) continue
    const tagged = own.map(
      (entry): SpoolEntry =>
        entry.kind === 'event' && !entry.event.agentId
          ? { kind: 'event', event: { ...entry.event, agentId: child } }
          : entry,
    )
    entries = mergeSpoolsByTime(entries, tagged)
  }
  return { entries, links, descendants }
}

function deleteCursorSessionSpools(
  repoRoot: string,
  sessionId: string,
  descendants: readonly string[],
): void {
  deleteSpool(repoRoot, 'cursor', sessionId)
  for (const child of descendants) {
    deleteSpool(repoRoot, 'cursor', child)
    try {
      rmSync(cursorLinkPath(repoRoot, child), { force: true })
    } catch {}
  }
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

function resolveHookCheckout(
  payload: Record<string, unknown>,
  fallbackCwd: string,
  env: Record<string, string | undefined>,
): GitCheckout {
  const direct = asString(payload.cwd)
  const workspaceRoot = Array.isArray(payload.workspace_roots)
    ? asString(payload.workspace_roots[0])
    : undefined
  if (workspaceRoot) {
    const wsCheckout = resolveCheckout(workspaceRoot)
    // A tool running inside a nested git repo under the workspace (such as `.agents/`) still
    // belongs to the workspace's checkout and spool; only an external directory (such as a linked
    // worktree) resolves its own.
    if (!direct || isWithin(wsCheckout.worktreeRoot, safeRealpath(direct))) {
      return wsCheckout
    }
    return resolveCheckout(direct)
  }
  return resolveCheckout(resolvePayloadCwd(payload, fallbackCwd, env))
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

type UsageDelta = {
  model?: string
  input?: number
  output?: number
  cacheRead?: number
  cacheWrite?: number
  costUsd?: number
}

/**
 * Cursor's `stop` and `subagentStop` token fields, sent at the payload's top level. Its
 * `input_tokens` counts cache reads and writes too, so the uncached input is what's left of it.
 */
function cursorTopLevelUsage(payload: Record<string, unknown>): Omit<UsageDelta, 'model'> {
  const total = asNumber(payload.input_tokens)
  const output = asNumber(payload.output_tokens)
  const cacheRead = asNumber(payload.cache_read_tokens)
  const cacheWrite = asNumber(payload.cache_write_tokens)
  const costUsd = asNumber(payload.estimated_cost)
  const input =
    total !== undefined ? Math.max(0, total - (cacheRead ?? 0) - (cacheWrite ?? 0)) : undefined
  return {
    ...(input !== undefined ? { input } : {}),
    ...(output !== undefined ? { output } : {}),
    ...(cacheRead !== undefined ? { cacheRead } : {}),
    ...(cacheWrite !== undefined ? { cacheWrite } : {}),
    ...(costUsd !== undefined ? { costUsd } : {}),
  }
}

function parseUsagePayload(payload: Record<string, unknown>): UsageDelta {
  const usage = isObj(payload.usage)
    ? payload.usage
    : isObj(payload.token_usage)
      ? payload.token_usage
      : undefined
  const model = asString(payload.model) ?? (usage ? asString(usage.model) : undefined)
  if (!usage) return { ...(model ? { model } : {}), ...cursorTopLevelUsage(payload) }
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
  const checkout = resolveHookCheckout(rawPayload, options.cwd ?? process.cwd(), env)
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
        subagentUsage: existing?.subagentUsage ?? null,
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
      const sumAgents = (pick: (a: SessionAgentRecord) => number | null) =>
        agents.reduce((acc, a) => acc + (pick(a) ?? 0), 0)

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
        subagentUsage: subagentUsageOf(agents),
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

  // A subagent's hooks carry its own conversation id and `parent_agent_id`; its work files under
  // the root session's spool, each event tagged with the subagent's id.
  const parentId = asString(payload.parent_agent_id)
  if (parentId && parentId !== sessionId) {
    recordCursorLink(repoRoot, sessionId, parentId, asString(payload.parent_tool_call_id))
  }
  const rootId =
    cursorAncestry(sessionId, (c) => readCursorLink(repoRoot, c)?.parent).at(-1) ?? sessionId
  const agentId = rootId !== sessionId ? sessionId : undefined
  const spool = (entry: SpoolEntry) => appendSpool(repoRoot, 'cursor', rootId, entry)
  const tag = (event: NormalizedEvent): NormalizedEvent => (agentId ? { ...event, agentId } : event)

  // Session-level hooks never fire for a subagent.
  if (
    agentId &&
    (lower === 'beforesubmitprompt' ||
      lower === 'sessionstart' ||
      lower === 'stop' ||
      lower === 'sessionend')
  ) {
    return
  }

  // Fast spool-only paths for mid-turn Cursor hooks (zero SQLite open, <30ms).
  if (lower === 'beforesubmitprompt') {
    if (worktreeRoot !== repoRoot) {
      spool({ kind: 'worktree', path: worktreeRoot })
    }
    spool({ kind: 'turn', ts })
    const rawPrompt =
      asString(payload.prompt) ?? asString(payload.user_prompt) ?? asString(payload.text)
    if (rawPrompt) {
      const title = sanitizeSessionTitle(rawPrompt)
      if (title) {
        spool({ kind: 'title', title, ts })
      }
    }
    const model = asString(payload.model)
    if (model) spool({ kind: 'usage', model })
    // Record only attachment file paths (metadata), never raw prompt text.
    const attachments = Array.isArray(payload.attachments) ? payload.attachments : []
    for (const att of attachments) {
      if (!isObj(att)) continue
      const rawPath = asString(att.filePath) ?? asString(att.file_path) ?? asString(att.path)
      if (!rawPath) continue
      const path = normalizeSessionPath(worktreeRoot, rawPath)
      if (!path) continue
      const skillName = skillNameFromPath(path)
      spool({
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
    spool({ kind: 'tool_call', ok })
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
      spool({ kind: 'event', event: tag(enriched) })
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
    spool({
      kind: 'event',
      event: tag({
        type: 'shell_exec',
        ts,
        tool: 'afterShellExecution',
        command,
        program,
        ok,
        ...(outMeta.exitCode !== undefined ? { exitCode: outMeta.exitCode } : {}),
        ...(durationMs !== undefined ? { durationMs } : {}),
      }),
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
    spool({
      kind: 'event',
      event: tag({
        type: 'tool_call',
        ts,
        tool: label,
        ok: true,
        ...(detail ? { detail } : {}),
        ...(durationMs !== undefined ? { durationMs } : {}),
      }),
    })
    return
  }

  if (lower === 'afterfileedit') {
    const rawPath =
      asString(payload.file_path) ?? asString(payload.filePath) ?? asString(payload.path)
    if (!rawPath) return
    const path = normalizeSessionPath(worktreeRoot, rawPath)
    if (!path) return
    spool({
      kind: 'event',
      event: tag({
        type: 'file_edit',
        ts,
        path,
        tool: 'afterFileEdit',
        ok: true,
      }),
    })
    return
  }

  if (lower === 'precompact') {
    spool({ kind: 'pre_compact' })
    return
  }

  // `subagentStart` and `subagentStop` fire in the spawning conversation, keyed by the Task call's
  // id. Only the stop names the subagent's own conversation, and links it to its spawner.
  const subagentId = asString(payload.subagent_id) ?? asString(payload.tool_call_id)
  if (lower === 'subagentstart') {
    if (!subagentId) return
    const agentType = asString(payload.subagent_type)?.slice(0, MAX_CURSOR_AGENT_TYPE_CHARS)
    const model = asString(payload.subagent_model)
    spool({
      kind: 'subagent_start',
      ts,
      subagentId,
      spawnerId: sessionId,
      ...(agentType ? { agentType } : {}),
      ...(model ? { model } : {}),
    })
    return
  }
  if (lower === 'subagentstop' && !subagentId) return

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
        subagentCount: existing?.subagentCount ?? 0,
        subagentUsage: existing?.subagentUsage ?? null,
        updatedAt: ts,
      }
      upsertSessionWithEvents(db, session, [{ type: 'session_start', ts }, ...alwaysApplyEvents])
      return
    }

    if (lower === 'stop' || lower === 'sessionend' || lower === 'subagentstop') {
      // Keep the parent session's canonical repo and worktree when a hook fires from a nested git
      // repository or another worktree without `workspace_roots`.
      const initialExisting = getSession(db, rootId)
      const sessionRepoRoot = initialExisting?.repoRoot ?? repoRoot
      const sessionWorktreeRoot = initialExisting?.worktreePath ?? worktreeRoot
      const effectiveRootId =
        sessionRepoRoot === repoRoot
          ? rootId
          : (cursorAncestry(sessionId, (c) => readCursorLink(sessionRepoRoot, c)?.parent).at(-1) ??
            rootId)
      const existing =
        effectiveRootId === rootId ? initialExisting : getSession(db, effectiveRootId)
      const sessionSpool = (entry: SpoolEntry) =>
        appendSpool(sessionRepoRoot, 'cursor', effectiveRootId, entry)

      if (lower === 'subagentstop') {
        const childId = asString(payload.child_conversation_id)
        if (childId) recordCursorLink(sessionRepoRoot, childId, sessionId, subagentId)
        const rawDescription = asString(payload.description)
        const description = rawDescription ? sanitizeSessionTitle(rawDescription) : null
        const status = asString(payload.status)
        const durationMs = asNumber(payload.duration_ms)
        sessionSpool({
          kind: 'subagent_stop',
          ts,
          subagentId: subagentId as string,
          spawnerId: sessionId,
          ...(childId ? { childId } : {}),
          ...(status ? { status } : {}),
          ...(durationMs !== undefined ? { durationMs } : {}),
          ...(description ? { description } : {}),
          ...cursorTopLevelUsage(payload),
        })
        // A subagent's stop records the session again, so a subagent that outlives its turn is
        // recorded, but only once the root session has a row: a nested subagent's spawner may not
        // be linked to its root yet.
        if (!existing) return
      }

      if (lower === 'stop') sessionSpool({ kind: 'turn_end', ts })
      if (lower !== 'subagentstop') {
        const usageDelta = parseUsagePayload(payload)
        if (
          usageDelta.input !== undefined ||
          usageDelta.output !== undefined ||
          usageDelta.cacheRead !== undefined ||
          usageDelta.cacheWrite !== undefined ||
          usageDelta.costUsd !== undefined ||
          usageDelta.model !== undefined
        ) {
          sessionSpool({ kind: 'usage', ...usageDelta })
        }
      }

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

      const family = readCursorSessionSpool(sessionRepoRoot, effectiveRootId)
      const prevHasEnded = existing
        ? listSessionEvents(db, effectiveRootId).some((e) => e.type === 'session_end')
        : false
      if (prevHasEnded && existing && !family.entries.some((e) => e.kind === 'prior_usage')) {
        const prevAgents = listAgentsForSessions(db, [effectiveRootId]).get(effectiveRootId) ?? []
        const sumPrev = (pick: (a: SessionAgentRecord) => number | null) =>
          prevAgents.reduce((acc, a) => acc + (pick(a) ?? 0), 0)
        const prior: SpoolEntry = {
          kind: 'prior_usage',
          input: Math.max(0, existing.inputTokens - sumPrev((a) => a.inputTokens)),
          output: Math.max(0, existing.outputTokens - sumPrev((a) => a.outputTokens)),
          cacheRead: Math.max(0, existing.cacheReadTokens - sumPrev((a) => a.cacheReadTokens)),
          cacheWrite: Math.max(0, existing.cacheWriteTokens - sumPrev((a) => a.cacheWriteTokens)),
          costUsd: existing.costUsd,
        }
        sessionSpool(prior)
        family.entries.push(prior)
      }

      materializeCursorSession(
        db,
        sessionRepoRoot,
        sessionWorktreeRoot,
        effectiveRootId,
        family.entries,
        {
          specs: sessionSpecs,
          ts,
          isEnd: lower === 'sessionend',
          links: family.links,
          // A subagent's stop carries its own duration and model, not the session's.
          ...(lower === 'subagentstop' ? {} : { payload }),
          checkout: sessionCheckout,
        },
      )

      const isLateSubagentStopAfterEnd =
        lower === 'subagentstop' &&
        existing?.endedAt !== null &&
        !family.entries.some(
          (e) =>
            e.kind === 'turn' ||
            e.kind === 'turn_end' ||
            e.kind === 'usage' ||
            e.kind === 'title' ||
            (e.kind === 'event' && !e.event.agentId),
        )
      if (lower === 'sessionend' || isLateSubagentStopAfterEnd) {
        deleteCursorSessionSpools(sessionRepoRoot, effectiveRootId, family.descendants)
      }
    }
  } finally {
    db.close()
  }
}

function eventDedupKey(e: NormalizedEvent): string {
  return `${e.type}|${e.ts}|${e.tool ?? ''}|${e.path ?? ''}|${e.command ?? ''}|${e.detail ?? ''}|${e.loadReason ?? ''}|${e.agentId ?? ''}`
}

/** A tool call the agent made, as opposed to session markers, attachments and skill-file loads. */
function isCursorToolEvent(e: NormalizedEvent): boolean {
  return (
    e.type !== 'session_end' &&
    e.type !== 'session_start' &&
    e.type !== 'turn_start' &&
    !(e.type === 'file_read' && e.loadReason === 'attachment') &&
    !(e.type === 'skill_load' && e.loadReason === 'skill_file_read')
  )
}

/** Whether a session's totals count its subagents' usage; null when it spawned none. */
function subagentUsageOf(agents: readonly SessionAgentRecord[]): SessionSubagentUsage | null {
  if (!agents.length) return null
  return agents.every((a) => a.inputTokens !== null) ? 'counted' : 'missing'
}

const isFailedEvent = (e: NormalizedEvent) =>
  e.ok === false || (e.exitCode !== undefined && e.exitCode !== null && e.exitCode !== 0)

type SubagentStartEntry = Extract<SpoolEntry, { kind: 'subagent_start' }>
type SubagentStopEntry = Extract<SpoolEntry, { kind: 'subagent_stop' }>

/**
 * One row per Cursor subagent in the session: each conversation its events are tagged with, or
 * that a `subagentStop` names. Tool calls, errors and timings come from its events (Cursor's own
 * `tool_call_count` reads 0). Its tokens and cost come only from `subagentStop`, which today sends
 * none, and are null without them: the parent's `stop` leaves subagents out, so nothing else
 * counts them.
 */
function buildCursorAgents(
  sessionId: string,
  events: readonly NormalizedEvent[],
  starts: ReadonlyMap<string, SubagentStartEntry>,
  stops: ReadonlyMap<string, SubagentStopEntry>,
  links: ReadonlyMap<string, CursorLink>,
  lazyTokensReadByAgent: ReadonlyMap<string, number>,
  prevAgentsById: ReadonlyMap<string, SessionAgentRecord> = new Map(),
): Array<SessionAgentRecord & { costUsd?: number }> {
  const stopByChild = new Map<string, SubagentStopEntry>()
  for (const stop of stops.values()) if (stop.childId) stopByChild.set(stop.childId, stop)
  const eventsByAgent = new Map<string, NormalizedEvent[]>()
  for (const e of events) {
    if (!e.agentId) continue
    const list = eventsByAgent.get(e.agentId) ?? []
    list.push(e)
    eventsByAgent.set(e.agentId, list)
  }
  const ids = new Set([...prevAgentsById.keys(), ...eventsByAgent.keys(), ...stopByChild.keys()])
  ids.delete(sessionId)

  const parentOf = (id: string): string | undefined => {
    const prev = prevAgentsById.get(id)
    const parent =
      links.get(id)?.parent ??
      stopByChild.get(id)?.spawnerId ??
      (prev ? (prev.parentAgentId ?? sessionId) : undefined)
    return parent && parent !== id ? parent : undefined
  }

  return [...ids].map((agentId) => {
    const prev = prevAgentsById.get(agentId)
    const chain = cursorAncestry(agentId, (c) => (c === sessionId ? undefined : parentOf(c)))
    const parent = chain[1]
    const spawnToolUseId =
      stopByChild.get(agentId)?.subagentId ??
      links.get(agentId)?.toolCallId ??
      prev?.spawnToolUseId ??
      undefined
    const start = spawnToolUseId ? starts.get(spawnToolUseId) : undefined
    const stop =
      stopByChild.get(agentId) ?? (spawnToolUseId ? stops.get(spawnToolUseId) : undefined)
    const own = eventsByAgent.get(agentId) ?? []
    const toolEvents = own.filter(isCursorToolEvent)
    const times = [prev?.startedAt, start?.ts, ...own.map((e) => e.ts), prev?.endedAt, stop?.ts]
      .map((t) => (t ? Date.parse(t) : Number.NaN))
      .filter((t) => Number.isFinite(t))
    const first = times.length ? Math.min(...times) : null
    const last = times.length ? Math.max(...times) : null
    const reported =
      stop !== undefined &&
      [stop.input, stop.output, stop.cacheRead, stop.cacheWrite].some((n) => n !== undefined)
    const prevReported = prev !== undefined && prev.inputTokens !== null
    const activeMs = computeActiveDurationFromEvents(own)
    const computedDurationMs =
      activeMs !== null && activeMs > 0
        ? activeMs
        : first !== null && last !== null
          ? last - first
          : null
    const durationMs =
      stop?.durationMs ??
      (!stop && prev?.durationMs !== null && prev?.durationMs !== undefined
        ? prev.durationMs
        : computedDurationMs)
    return {
      sessionId,
      agentId,
      parentAgentId: parent && parent !== sessionId ? parent : (prev?.parentAgentId ?? null),
      spawnToolUseId: spawnToolUseId ?? null,
      agentType: start?.agentType ?? prev?.agentType ?? null,
      description: stop?.description ?? prev?.description ?? null,
      model: start?.model ?? prev?.model ?? null,
      depth: chain.length > 1 ? chain.length - 1 : (prev?.depth ?? 1),
      background: prev?.background ?? false,
      finished: stop !== undefined ? stop.status === 'completed' : (prev?.finished ?? false),
      startedAt: first !== null ? new Date(first).toISOString() : null,
      endedAt: stop?.ts ?? prev?.endedAt ?? (last !== null ? new Date(last).toISOString() : null),
      durationMs,
      inputTokens: reported ? (stop?.input ?? 0) : prevReported ? prev.inputTokens : null,
      outputTokens: reported ? (stop?.output ?? 0) : prevReported ? prev.outputTokens : null,
      cacheReadTokens: reported
        ? (stop?.cacheRead ?? 0)
        : prevReported
          ? prev.cacheReadTokens
          : null,
      cacheWriteTokens: reported
        ? (stop?.cacheWrite ?? 0)
        : prevReported
          ? prev.cacheWriteTokens
          : null,
      toolCalls: own.length > 0 ? toolEvents.length : (prev?.toolCalls ?? 0),
      toolErrors:
        own.length > 0 ? toolEvents.filter(isFailedEvent).length : (prev?.toolErrors ?? 0),
      lazyTokensRead: lazyTokensReadByAgent.get(agentId) ?? prev?.lazyTokensRead ?? 0,
      ...(stop?.costUsd !== undefined ? { costUsd: stop.costUsd } : {}),
    }
  })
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
    /** Recorded Cursor subagent links, by child id. */
    links?: ReadonlyMap<string, CursorLink>
  },
): void {
  const { specs, ts, isEnd, payload, checkout } = options
  const existing = getSession(db, sessionId)
  const sessionRepoRoot = existing?.repoRoot ?? repoRoot
  const spoolWorktree =
    spool.find(
      (entry): entry is Extract<SpoolEntry, { kind: 'worktree' }> => entry.kind === 'worktree',
    )?.path ?? null
  const effectiveWorktree = existing?.worktreePath ?? spoolWorktree ?? worktreeRoot
  const snapshotDir = existsSync(effectiveWorktree) ? effectiveWorktree : sessionRepoRoot
  const snapshotTarget =
    checkout?.worktreeRoot === snapshotDir && checkout?.repoRoot === sessionRepoRoot
      ? checkout
      : snapshotDir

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
    const files = readSnapshotFiles(db, sessionRepoRoot, startHash)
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
  const prevAgents =
    existing && prevHasEndedTurn
      ? (listAgentsForSessions(db, [sessionId]).get(sessionId) ?? [])
      : []
  const prevAgentsById = new Map(prevAgents.map((a) => [a.agentId, a]))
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
  const subagentStarts = new Map<string, SubagentStartEntry>()
  const subagentStops = new Map<string, SubagentStopEntry>()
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
    } else if (entry.kind === 'subagent_start') {
      subagentStarts.set(entry.subagentId, entry)
    } else if (entry.kind === 'subagent_stop') {
      subagentStops.set(entry.subagentId, entry)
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
  const realToolEvents = mergedToolEvents.filter(isCursorToolEvent)
  const effectiveToolCalls =
    realToolEvents.length > 0
      ? realToolEvents.length
      : spoolToolCalls > 0
        ? spoolToolCalls
        : (parsed?.toolCalls ?? 0)
  const effectiveToolErrors =
    realToolEvents.length > 0
      ? realToolEvents.filter(isFailedEvent).length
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
  const snapshotFiles = startHash ? readSnapshotFiles(db, sessionRepoRoot, startHash) : []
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
  const { events, lazyTokensRead, lazyTokensReadByAgent } = attributeReadTokens(
    combined,
    snapshotFiles,
    'cursor',
  )
  const agentsWithCost = buildCursorAgents(
    sessionId,
    events,
    subagentStarts,
    subagentStops,
    options.links ?? new Map(),
    lazyTokensReadByAgent,
    prevAgentsById,
  )
  const agents: SessionAgentRecord[] = agentsWithCost.map(({ costUsd: _cost, ...agent }) => agent)
  const sumAgents = (pick: (a: SessionAgentRecord) => number | null) =>
    agents.reduce((acc, a) => acc + (pick(a) ?? 0), 0)
  for (const agent of agentsWithCost) {
    if (agent.costUsd !== undefined && agent.costUsd > 0) {
      costSum += agent.costUsd
      hasCost = true
    }
  }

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

  // Preserve prior main-agent usage across resumed turns or a late `subagentStop` after `sessionEnd`.
  const priorUsage = spool.find(
    (entry): entry is Extract<SpoolEntry, { kind: 'prior_usage' }> => entry.kind === 'prior_usage',
  )
  const sumPrevAgents = (pick: (a: SessionAgentRecord) => number | null) =>
    prevAgents.reduce((acc, a) => acc + (pick(a) ?? 0), 0)
  const baseMainInput = priorUsage
    ? priorUsage.input
    : prevHasEndedTurn && existing
      ? Math.max(0, existing.inputTokens - sumPrevAgents((a) => a.inputTokens))
      : 0
  const baseMainOutput = priorUsage
    ? priorUsage.output
    : prevHasEndedTurn && existing
      ? Math.max(0, existing.outputTokens - sumPrevAgents((a) => a.outputTokens))
      : 0
  const baseMainCacheRead = priorUsage
    ? priorUsage.cacheRead
    : prevHasEndedTurn && existing
      ? Math.max(0, existing.cacheReadTokens - sumPrevAgents((a) => a.cacheReadTokens))
      : 0
  const baseMainCacheWrite = priorUsage
    ? priorUsage.cacheWrite
    : prevHasEndedTurn && existing
      ? Math.max(0, existing.cacheWriteTokens - sumPrevAgents((a) => a.cacheWriteTokens))
      : 0
  const baseCostUsd = priorUsage
    ? priorUsage.costUsd
    : prevHasEndedTurn && existing
      ? existing.costUsd
      : null

  // Each subagent is its own conversation, so its tokens add to the main agent's.
  const finalInput =
    (inputTokens > 0
      ? baseMainInput + inputTokens
      : Math.max(baseMainInput, parsed?.inputTokens ?? 0)) + sumAgents((a) => a.inputTokens)
  const finalOutput =
    (outputTokens > 0
      ? baseMainOutput + outputTokens
      : Math.max(baseMainOutput, parsed?.outputTokens ?? 0)) + sumAgents((a) => a.outputTokens)
  const finalCacheRead =
    (cacheReadTokens > 0
      ? baseMainCacheRead + cacheReadTokens
      : Math.max(baseMainCacheRead, parsed?.cacheReadTokens ?? 0)) +
    sumAgents((a) => a.cacheReadTokens)
  const finalCacheWrite =
    (cacheWriteTokens > 0
      ? baseMainCacheWrite + cacheWriteTokens
      : Math.max(baseMainCacheWrite, parsed?.cacheWriteTokens ?? 0)) +
    sumAgents((a) => a.cacheWriteTokens)
  const endedTurnCount = events.filter((e) => e.type === 'session_end').length

  const session: SessionRecord = {
    sessionId,
    repoRoot: sessionRepoRoot,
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
    costUsd:
      baseCostUsd !== null || hasCost
        ? Math.round(((baseCostUsd ?? 0) + costSum) * 1e6) / 1e6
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
    subagentCount: agents.length,
    subagentUsage: subagentUsageOf(agents),
    updatedAt: ts,
  }
  // Any subagent recorded on its own before its link arrived is removed in the same transaction.
  const orphans = options.links
    ? cursorDescendants(sessionId, options.links).filter(
        (id) => getSession(db, id)?.harness === 'cursor',
      )
    : []
  upsertSessionWithEvents(db, session, events, agents, orphans)
}

export type LiveSpoolFile = {
  harness: SessionHarness
  sessionId: string
  file: string
  mtimeMs: number
  entries: SpoolEntry[]
}

/**
 * Lists all non-empty spool files currently in `.reeval/sessions-spool/` for real-time views. A
 * Cursor subagent's own spool is part of its root session's, so it isn't listed.
 */
export function listLiveSpools(repoRoot: string): LiveSpoolFile[] {
  const dir = sessionsSpoolDir(repoRoot)
  if (!existsSync(dir)) return []
  let names: string[]
  try {
    names = readdirSync(dir)
  } catch {
    return []
  }
  const cursorLinks = readCursorLinks(repoRoot)
  const out: LiveSpoolFile[] = []
  for (const name of names) {
    const match = /^(cursor|claude-code)_(.+)\.jsonl$/.exec(name)
    if (!match?.[1] || !match[2]) continue
    if (match[1] === 'cursor' && cursorLinks.has(match[2])) continue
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

function cursorFamilyLatestMtimeMs(
  repoRoot: string,
  rootMtimeMs: number,
  descendants: readonly string[],
): number {
  let latest = rootMtimeMs
  for (const child of descendants) {
    for (const file of [spoolPath(repoRoot, 'cursor', child), cursorLinkPath(repoRoot, child)]) {
      try {
        const mtime = statSync(file).mtimeMs
        if (mtime > latest) latest = mtime
      } catch {}
    }
  }
  return latest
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
      const spool = readCursorSessionSpool(repoRoot, item.sessionId)
      if (!spool.entries.length) continue
      const existing = getSession(db, item.sessionId)
      const spoolToolCalls = spool.entries.filter((e) => e.kind === 'tool_call').length
      const latestMtimeMs = cursorFamilyLatestMtimeMs(repoRoot, item.mtimeMs, spool.descendants)
      const hasOrphan = spool.descendants.some((id) => getSession(db, id)?.harness === 'cursor')
      const existingUpdatedMs = existing ? Date.parse(existing.updatedAt) : Number.NaN
      if (
        existing &&
        existing.harness === 'cursor' &&
        Number.isFinite(existingUpdatedMs) &&
        existingUpdatedMs >= latestMtimeMs &&
        existing.toolCalls >= spoolToolCalls &&
        !hasOrphan &&
        (existing.subagentCount ?? 0) >= spool.descendants.length
      ) {
        continue
      }
      const ts = new Date(latestMtimeMs).toISOString()
      materializeCursorSession(db, repoRoot, repoRoot, item.sessionId, spool.entries, {
        specs,
        ts,
        isEnd: false,
        links: spool.links,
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
 * (in either order — Cursor often fires `afterFileEdit` slightly before `postToolUse`), from the
 * same agent.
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
      if (other.agentId !== candidate.agentId) continue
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
