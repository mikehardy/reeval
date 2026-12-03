// Fast, fail-open hook ingestion for Claude Code and Cursor.
// Metadata-only: never stores prompt text, assistant responses, tool outputs, or file contents.
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import picomatch from 'picomatch'
import {
  getSession,
  openSessionsDb,
  readSnapshotFiles,
  saveContextSnapshot,
  upsertSessionWithEvents,
} from './db.ts'
import {
  normalizeSessionPath,
  resolveRepoRoot,
  SESSIONS_SPECS_RELATIVE,
  sessionsDbPath,
  sessionsSpoolDir,
  skillNameFromPath,
} from './paths.ts'
import { snapshotContext } from './snapshot.ts'
import { normalizeToolCall, parseTranscriptJsonl } from './transcript.ts'
import type {
  ContextFileSnapshot,
  NormalizedEvent,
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

type SpoolEntry =
  | { kind: 'event'; event: NormalizedEvent }
  | { kind: 'turn' }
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

function readSpool(repoRoot: string, harness: SessionHarness, sessionId: string): SpoolEntry[] {
  const file = spoolPath(repoRoot, harness, sessionId)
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

function deleteSpool(repoRoot: string, harness: SessionHarness, sessionId: string): void {
  try {
    rmSync(spoolPath(repoRoot, harness, sessionId), { force: true })
  } catch {}
}

/** Scales estimated tokens for a file read by `lineLimit / file.lines` when bounded. */
function attributeReadTokens(
  events: NormalizedEvent[],
  snapshotFiles: readonly ContextFileSnapshot[],
): { events: NormalizedEvent[]; lazyTokensRead: number } {
  const byPath = new Map(snapshotFiles.map((f) => [f.path, f]))
  let lazyTokensRead = 0
  const enriched = events.map((e) => {
    if (e.type !== 'file_read' || !e.path) return e
    const file = byPath.get(e.path)
    if (!file) return e
    const baseTokens =
      file.lazyTokens > 0 ? file.lazyTokens : file.eagerTokensCursor || file.eagerTokensClaude
    const fraction =
      e.lineLimit !== undefined && file.lines > 0
        ? Math.min(1, Math.max(0.01, e.lineLimit / file.lines))
        : 1
    const estTokens = Math.max(1, Math.round(baseTokens * fraction))
    const isLazyDoc =
      file.kind === 'spec_doc' ||
      (file.kind === 'skill' && file.lazyTokens > 0) ||
      file.lazyTokens > 0
    if (isLazyDoc && e.loadReason !== 'frontmatter_always_apply') {
      lazyTokensRead += estTokens
    }
    return {
      ...e,
      estTokens,
      ...(isLazyDoc ? { isLazyDoc: true } : {}),
    }
  })
  return { events: enriched, lazyTokensRead }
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

function resolvePayloadCwd(payload: Record<string, unknown>, fallbackCwd: string): string {
  const direct = asString(payload.cwd)
  if (direct) return direct
  if (Array.isArray(payload.workspace_roots)) {
    const first = asString(payload.workspace_roots[0])
    if (first) return first
  }
  return fallbackCwd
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

  const ts =
    asString(rawPayload.timestamp) ??
    asString(rawPayload.ts) ??
    options.now?.() ??
    new Date().toISOString()
  const cwd = resolvePayloadCwd(rawPayload, options.cwd ?? process.cwd())
  const repoRoot = resolveRepoRoot(cwd)
  const dbPath = options.dbPath ?? sessionsDbPath(repoRoot)

  if (harness === 'claude-code') {
    ingestClaudeCode(repoRoot, dbPath, sessionId, eventName, rawPayload, ts)
  } else {
    ingestCursor(repoRoot, dbPath, sessionId, eventName, rawPayload, ts)
  }
}

function ingestClaudeCode(
  repoRoot: string,
  dbPath: string,
  sessionId: string,
  eventName: string,
  payload: Record<string, unknown>,
  ts: string,
): void {
  const lower = eventName.toLowerCase()

  // Fast spool-only path for InstructionsLoaded (no SQLite open).
  if (lower === 'instructionsloaded') {
    const rawPath = asString(payload.file_path) ?? asString(payload.path)
    if (!rawPath) return
    const path = normalizeSessionPath(repoRoot, rawPath)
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

  const specs = readHookSpecs(repoRoot)
  const db = openSessionsDb(repoRoot, dbPath)
  try {
    if (lower === 'sessionstart') {
      const snap = snapshotContext(repoRoot, specs)
      saveContextSnapshot(db, snap, ts)
      const existing = getSession(db, sessionId)
      const session: SessionRecord = {
        sessionId,
        repoRoot,
        harness: 'claude-code',
        model: asString(payload.model) ?? existing?.model ?? null,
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
        lazyTokensAvailable: snap.lazyTokens,
        lazyTokensRead: existing?.lazyTokensRead ?? 0,
        toolCalls: existing?.toolCalls ?? 0,
        toolErrors: existing?.toolErrors ?? 0,
        preCompacts: existing?.preCompacts ?? 0,
        updatedAt: ts,
      }
      upsertSessionWithEvents(db, session, [{ type: 'session_start', ts }])
      return
    }

    if (lower === 'stop' || lower === 'sessionend') {
      const existing = getSession(db, sessionId)
      let startHash = existing?.bundleHashStart ?? null
      let eagerTokens = existing?.eagerTokens ?? 0
      let lazyTokensAvailable = existing?.lazyTokensAvailable ?? 0
      let gitSha = existing?.gitSha ?? null
      let gitBranch = existing?.gitBranch ?? null

      if (!startHash) {
        const snap = snapshotContext(repoRoot, specs)
        saveContextSnapshot(db, snap, ts)
        startHash = snap.hash
        eagerTokens = snap.eagerTokensClaude
        lazyTokensAvailable = snap.lazyTokens
        gitSha = snap.gitSha
        gitBranch = snap.gitBranch
      }

      let endHash = existing?.bundleHashEnd ?? null
      let bundleModified = existing?.bundleModified ?? false
      if (lower === 'sessionend') {
        const endSnap = snapshotContext(repoRoot, specs)
        saveContextSnapshot(db, endSnap, ts)
        endHash = endSnap.hash
        bundleModified = startHash !== null && endHash !== startHash
      }

      const transcriptPath = asString(payload.transcript_path) ?? ''
      const parsed = parseTranscriptJsonl(transcriptPath, repoRoot)
      const spool = readSpool(repoRoot, 'claude-code', sessionId)
      const spooledEvents = spool.flatMap((entry) => (entry.kind === 'event' ? [entry.event] : []))

      const snapshotFiles = startHash ? readSnapshotFiles(db, repoRoot, startHash) : []
      const combined: NormalizedEvent[] = [
        { type: 'session_start', ts: existing?.startedAt ?? ts },
        ...spooledEvents,
        ...parsed.events,
        ...(lower === 'sessionend' ? [{ type: 'session_end' as const, ts }] : []),
      ]
      const { events, lazyTokensRead } = attributeReadTokens(combined, snapshotFiles)

      const startedAt = existing?.startedAt ?? ts
      const endedAt = lower === 'sessionend' ? ts : (existing?.endedAt ?? null)
      const wallDurationMs =
        endedAt !== null
          ? Math.max(0, Date.parse(endedAt) - Date.parse(startedAt))
          : Math.max(0, Date.parse(ts) - Date.parse(startedAt))
      const parsedTimestamps = parsed.events
        .map((e) => Date.parse(e.ts))
        .filter((t) => Number.isFinite(t))
      const transcriptDurationMs =
        parsedTimestamps.length >= 2
          ? Math.max(0, Math.max(...parsedTimestamps) - Math.min(...parsedTimestamps))
          : 0
      const durationMs = Math.max(
        Number.isFinite(wallDurationMs) ? wallDurationMs : 0,
        transcriptDurationMs,
      )

      const session: SessionRecord = {
        sessionId,
        repoRoot,
        harness: 'claude-code',
        model: parsed.model ?? asString(payload.model) ?? existing?.model ?? null,
        startedAt,
        endedAt,
        durationMs: Number.isFinite(durationMs) ? durationMs : null,
        gitSha,
        gitBranch,
        turns: Math.max(parsed.turns, existing?.turns ?? 0),
        inputTokens: parsed.inputTokens,
        outputTokens: parsed.outputTokens,
        cacheReadTokens: parsed.cacheReadTokens,
        cacheWriteTokens: parsed.cacheWriteTokens,
        turn1InputTokens: parsed.turn1InputTokens ?? existing?.turn1InputTokens ?? null,
        costUsd: parsed.costUsd ?? existing?.costUsd ?? null,
        bundleHashStart: startHash,
        bundleHashEnd: endHash,
        bundleModified,
        eagerTokens,
        lazyTokensAvailable,
        lazyTokensRead,
        toolCalls: parsed.toolCalls,
        toolErrors: parsed.toolErrors,
        preCompacts: existing?.preCompacts ?? 0,
        updatedAt: ts,
      }
      upsertSessionWithEvents(db, session, events)
      if (lower === 'sessionend') deleteSpool(repoRoot, 'claude-code', sessionId)
    }
  } finally {
    db.close()
  }
}

function ingestCursor(
  repoRoot: string,
  dbPath: string,
  sessionId: string,
  eventName: string,
  payload: Record<string, unknown>,
  ts: string,
): void {
  const lower = eventName.toLowerCase()

  // Fast spool-only paths for mid-turn Cursor hooks (zero SQLite open, <30ms).
  if (lower === 'beforesubmitprompt') {
    appendSpool(repoRoot, 'cursor', sessionId, { kind: 'turn' })
    // Record only attachment file paths (metadata), never prompt text.
    const attachments = Array.isArray(payload.attachments) ? payload.attachments : []
    for (const att of attachments) {
      if (!isObj(att)) continue
      const rawPath = asString(att.filePath) ?? asString(att.file_path) ?? asString(att.path)
      if (!rawPath) continue
      const path = normalizeSessionPath(repoRoot, rawPath)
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
    const ok = lower === 'posttooluse'
    appendSpool(repoRoot, 'cursor', sessionId, { kind: 'tool_call', ok })
    const tool = asString(payload.tool_name) ?? asString(payload.toolName) ?? asString(payload.tool)
    if (!tool) return
    const input = isObj(payload.tool_input)
      ? payload.tool_input
      : isObj(payload.input)
        ? payload.input
        : {}
    const durationMs = asNumber(payload.duration_ms) ?? asNumber(payload.duration)
    const exitCode = asNumber(payload.exit_code) ?? asNumber(payload.exitCode)
    const normalized = normalizeToolCall({
      tool,
      input,
      repoRoot,
      ts,
      ok,
      ...(exitCode !== undefined ? { exitCode } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
    })
    for (const event of normalized) {
      appendSpool(repoRoot, 'cursor', sessionId, { kind: 'event', event })
    }
    return
  }

  if (lower === 'afterfileedit') {
    const rawPath =
      asString(payload.file_path) ?? asString(payload.filePath) ?? asString(payload.path)
    if (!rawPath) return
    const path = normalizeSessionPath(repoRoot, rawPath)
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

  const specs = readHookSpecs(repoRoot)
  const db = openSessionsDb(repoRoot, dbPath)
  try {
    if (lower === 'sessionstart') {
      const snap = snapshotContext(repoRoot, specs)
      saveContextSnapshot(db, snap, ts)
      const existing = getSession(db, sessionId)
      const alwaysApplyEvents = simulateCursorRuleLoads(snap.files, [], ts)
      const session: SessionRecord = {
        sessionId,
        repoRoot,
        harness: 'cursor',
        model: asString(payload.model) ?? existing?.model ?? null,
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
        lazyTokensAvailable: snap.lazyTokens,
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

      const existing = getSession(db, sessionId)
      let startHash = existing?.bundleHashStart ?? null
      let eagerTokens = existing?.eagerTokens ?? 0
      let lazyTokensAvailable = existing?.lazyTokensAvailable ?? 0
      let gitSha = existing?.gitSha ?? null
      let gitBranch = existing?.gitBranch ?? null

      if (!startHash) {
        const snap = snapshotContext(repoRoot, specs)
        saveContextSnapshot(db, snap, ts)
        startHash = snap.hash
        eagerTokens = snap.eagerTokensCursor
        lazyTokensAvailable = snap.lazyTokens
        gitSha = snap.gitSha
        gitBranch = snap.gitBranch
      }

      let endHash = existing?.bundleHashEnd ?? null
      let bundleModified = existing?.bundleModified ?? false
      if (lower === 'sessionend') {
        const endSnap = snapshotContext(repoRoot, specs)
        saveContextSnapshot(db, endSnap, ts)
        endHash = endSnap.hash
        bundleModified = startHash !== null && endHash !== startHash
      }

      const spool = readSpool(repoRoot, 'cursor', sessionId)
      const transcriptPath = asString(payload.transcript_path) ?? ''
      const parsed = transcriptPath ? parseTranscriptJsonl(transcriptPath, repoRoot) : null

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
      let model = existing?.model ?? asString(payload.model) ?? null
      const spoolEvents: NormalizedEvent[] = []

      for (const entry of spool) {
        if (entry.kind === 'turn') spoolTurns++
        else if (entry.kind === 'pre_compact') preCompacts++
        else if (entry.kind === 'tool_call') {
          spoolToolCalls++
          if (!entry.ok) spoolToolErrors++
        } else if (entry.kind === 'event') {
          spoolEvents.push(entry.event)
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

      // Deduplicate `afterFileEdit` when `postToolUse` already recorded an edit on the same path
      // at the exact same turn/timestamp window.
      const mergedToolEvents = dedupeCursorEdits(
        spoolEvents.length > 0 ? spoolEvents : (parsed?.events ?? []),
      )
      const touchedPaths = [
        ...new Set(
          mergedToolEvents
            .filter((e) => (e.type === 'file_read' || e.type === 'file_edit') && e.path)
            .map((e) => e.path as string),
        ),
      ]
      const snapshotFiles = startHash ? readSnapshotFiles(db, repoRoot, startHash) : []
      const simulatedRules = simulateCursorRuleLoads(
        snapshotFiles,
        touchedPaths,
        existing?.startedAt ?? ts,
      )

      const combined: NormalizedEvent[] = [
        { type: 'session_start', ts: existing?.startedAt ?? ts },
        ...simulatedRules,
        ...mergedToolEvents,
        ...(lower === 'sessionend' ? [{ type: 'session_end' as const, ts }] : []),
      ]
      const { events, lazyTokensRead } = attributeReadTokens(combined, snapshotFiles)

      const startedAt = existing?.startedAt ?? ts
      const endedAt = lower === 'sessionend' ? ts : (existing?.endedAt ?? null)
      const wallDurationMs =
        endedAt !== null
          ? Math.max(0, Date.parse(endedAt) - Date.parse(startedAt))
          : Math.max(0, Date.parse(ts) - Date.parse(startedAt))
      const payloadDurationMs = asNumber(payload.duration_ms)
      const durationMs =
        payloadDurationMs !== undefined && payloadDurationMs >= 0
          ? payloadDurationMs
          : wallDurationMs

      const finalInput = inputTokens > 0 ? inputTokens : (parsed?.inputTokens ?? 0)
      const finalOutput = outputTokens > 0 ? outputTokens : (parsed?.outputTokens ?? 0)
      const finalCacheRead = cacheReadTokens > 0 ? cacheReadTokens : (parsed?.cacheReadTokens ?? 0)
      const finalCacheWrite =
        cacheWriteTokens > 0 ? cacheWriteTokens : (parsed?.cacheWriteTokens ?? 0)

      const session: SessionRecord = {
        sessionId,
        repoRoot,
        harness: 'cursor',
        model: model ?? parsed?.model ?? null,
        startedAt,
        endedAt,
        durationMs: Number.isFinite(durationMs) ? durationMs : null,
        gitSha,
        gitBranch,
        turns: Math.max(spoolTurns, parsed?.turns ?? 0, existing?.turns ?? 0),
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
        toolCalls: spoolToolCalls > 0 ? spoolToolCalls : (parsed?.toolCalls ?? 0),
        toolErrors: spoolToolCalls > 0 ? spoolToolErrors : (parsed?.toolErrors ?? 0),
        preCompacts,
        updatedAt: ts,
      }
      upsertSessionWithEvents(db, session, events)
      if (lower === 'sessionend') deleteSpool(repoRoot, 'cursor', sessionId)
    }
  } finally {
    db.close()
  }
}

/** Drops duplicate `afterFileEdit` entries immediately following a `postToolUse` edit for the same path. */
function dedupeCursorEdits(events: readonly NormalizedEvent[]): NormalizedEvent[] {
  const out: NormalizedEvent[] = []
  for (const e of events) {
    const prev = out.at(-1)
    if (
      e.type === 'file_edit' &&
      e.tool === 'afterFileEdit' &&
      prev?.type === 'file_edit' &&
      prev.tool !== 'afterFileEdit' &&
      prev.path === e.path
    ) {
      continue
    }
    out.push(e)
  }
  return out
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
