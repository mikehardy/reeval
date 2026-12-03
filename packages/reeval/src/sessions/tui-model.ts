// Pure view model, reducer, search filter, and line renderer for the interactive
// `reeval sessions report` live TUI. Zero React/Ink imports so it is fast and unit-testable.
import { existsSync } from 'node:fs'
import { formatDuration, plural } from '../text.ts'
import type { Colors } from '../ui/colors.ts'
import {
  listEventsForSessions,
  listSessions,
  openSessionsDb,
  readLatestSnapshotHash,
  readSnapshotFiles,
} from './db.ts'
import { dedupeCursorEvents, type LiveSpoolFile, listLiveSpools, type SpoolEntry } from './hook.ts'
import {
  resolveRepoRoot,
  sessionsDbPath,
  summarizeShellProgram,
  synthesizeFallbackTitle,
} from './paths.ts'
import { buildSessionsReport, type SessionsReport } from './report.ts'
import { snapshotContext } from './snapshot.ts'
import { loadRepoSpecs, resolveSpec } from './spec.ts'
import type {
  ContextFileSnapshot,
  NormalizedEvent,
  SessionHarness,
  SessionRecord,
} from './types.ts'

const ACTIVE_SESSION_WINDOW_MS = 30 * 60_000
const SLOW_TOOL_MS = 10_000

const SYNTHETIC_READ_REASONS = new Set([
  'frontmatter_always_apply',
  'frontmatter_glob_match',
  'instructions_loaded',
  'attachment',
])

export type TuiDocRead = {
  path: string
  reads: number
  estTokens: number
  isSkill: boolean
}

export type TuiShellFailure = {
  program: string
  command: string
  exitCode: number | null
  durationMs: number | null
}

export type TuiSlowCall = {
  tool: string
  label: string
  durationMs: number
  ok: boolean | null
}

export type TuiThread = {
  sessionId: string
  harness: SessionHarness
  model: string | null
  title: string
  hasExplicitTitle: boolean
  isLive: boolean
  startedAt: string
  endedAt: string | null
  updatedAt: string
  durationMs: number | null
  gitBranch: string | null
  gitSha: string | null
  turns: number
  toolCalls: number
  toolErrors: number
  eagerTokens: number
  lazyTokensAvailable: number
  lazyTokensRead: number
  costUsd: number | null
  bundleHashStart: string | null
  bundleHashEnd: string | null
  bundleModified: boolean
  docReads: TuiDocRead[]
  editedFiles: Array<{ path: string; edits: number }>
  shellFailures: TuiShellFailure[]
  slowCalls: TuiSlowCall[]
  events: NormalizedEvent[]
  /** Lowercased search haystack across title, id, harness, model, branch, docs, files, commands. */
  searchHaystack: string
}

export type TuiSnapshot = {
  repoRoot: string
  refreshedAt: string
  sinceLabel: string | null
  harnessFilter: SessionHarness | null
  active: TuiThread[]
  historic: TuiThread[]
  report: SessionsReport
}

export type TuiTab = 'threads' | 'overview'

export type TuiState = {
  snapshot: TuiSnapshot
  tab: TuiTab
  selectedId: string | null
  expandedIds: Set<string>
  searchActive: boolean
  searchQuery: string
  overviewScroll: number
  quit: boolean
}

export type TuiKeyEvent = {
  input: string
  upArrow?: boolean
  downArrow?: boolean
  return?: boolean
  escape?: boolean
  backspace?: boolean
  delete?: boolean
  tab?: boolean
  ctrl?: boolean
}

function isRepoLocalMarkdown(path: string): boolean {
  if (!/\.mdx?$/i.test(path)) return false
  if (
    path.startsWith('~/') ||
    path.startsWith('/') ||
    path.startsWith('../') ||
    /^[A-Za-z]:\//.test(path)
  ) {
    return false
  }
  return !(
    path === 'node_modules' ||
    path.startsWith('node_modules/') ||
    path.includes('/node_modules/')
  )
}

function summarizeThreadDetails(
  events: readonly NormalizedEvent[],
  snapshotByPath: ReadonlyMap<string, ContextFileSnapshot>,
): {
  docReads: TuiDocRead[]
  editedFiles: Array<{ path: string; edits: number }>
  shellFailures: TuiShellFailure[]
  slowCalls: TuiSlowCall[]
  allPaths: string[]
  allPrograms: string[]
} {
  const docMap = new Map<string, TuiDocRead>()
  const editMap = new Map<string, number>()
  const shellFailures: TuiShellFailure[] = []
  const slowCalls: TuiSlowCall[] = []
  const allPaths = new Set<string>()
  const allPrograms = new Set<string>()

  for (const e of events) {
    if (e.path) allPaths.add(e.path)
    const failed =
      e.ok === false || (e.exitCode !== undefined && e.exitCode !== null && e.exitCode !== 0)

    if (e.type === 'file_read' && e.path) {
      const isContext =
        snapshotByPath.has(e.path) || e.isLazyDoc || !!e.skillName || isRepoLocalMarkdown(e.path)
      if (
        isContext &&
        e.loadReason !== 'frontmatter_always_apply' &&
        e.loadReason !== 'attachment'
      ) {
        const cur = docMap.get(e.path) ?? {
          path: e.path,
          reads: 0,
          estTokens: 0,
          isSkill: !!e.skillName || snapshotByPath.get(e.path)?.kind === 'skill',
        }
        cur.reads++
        cur.estTokens += e.estTokens ?? 0
        docMap.set(e.path, cur)
      }
    } else if (e.type === 'skill_load' && e.skillName && !e.path) {
      const key = `skill:${e.skillName}`
      const cur = docMap.get(key) ?? { path: key, reads: 0, estTokens: 0, isSkill: true }
      cur.reads++
      docMap.set(key, cur)
    } else if (e.type === 'file_edit' && e.path) {
      editMap.set(e.path, (editMap.get(e.path) ?? 0) + 1)
    } else if (e.type === 'shell_exec') {
      const prog = e.command ? summarizeShellProgram(e.command) : e.program || '(shell)'
      allPrograms.add(prog)
      if (failed) {
        shellFailures.push({
          program: prog,
          command: e.command ?? prog,
          exitCode: e.exitCode ?? null,
          durationMs: e.durationMs ?? null,
        })
      }
    }

    const isRealTool =
      !!e.tool &&
      e.type !== 'session_start' &&
      e.type !== 'session_end' &&
      e.tool !== 'afterFileEdit' &&
      !(e.type === 'file_read' && e.loadReason && SYNTHETIC_READ_REASONS.has(e.loadReason)) &&
      !(e.type === 'skill_load' && e.loadReason === 'skill_file_read')

    if (isRealTool && e.tool && e.durationMs !== undefined && e.durationMs >= SLOW_TOOL_MS) {
      const toolName = e.tool === 'afterShellExecution' ? 'Shell' : e.tool
      const label =
        e.type === 'shell_exec'
          ? e.command
            ? summarizeShellProgram(e.command)
            : e.program || toolName
          : (e.type === 'file_read' || e.type === 'file_edit') && e.path
            ? e.path
            : e.type === 'skill_load' && e.skillName
              ? e.skillName
              : toolName
      slowCalls.push({
        tool: toolName,
        label,
        durationMs: e.durationMs,
        ok: e.ok ?? null,
      })
    }
  }

  return {
    docReads: [...docMap.values()].sort(
      (a, b) => b.estTokens - a.estTokens || b.reads - a.reads || a.path.localeCompare(b.path),
    ),
    editedFiles: [...editMap.entries()]
      .map(([path, edits]) => ({ path, edits }))
      .sort((a, b) => b.edits - a.edits || a.path.localeCompare(b.path)),
    shellFailures,
    slowCalls: slowCalls.sort((a, b) => b.durationMs - a.durationMs),
    allPaths: [...allPaths],
    allPrograms: [...allPrograms],
  }
}

function buildThreadFromRecord(
  session: SessionRecord,
  events: readonly NormalizedEvent[],
  snapshotByPath: ReadonlyMap<string, ContextFileSnapshot>,
  isLive: boolean,
  spoolOverlay?: LiveSpoolFile,
): TuiThread {
  let mergedEvents = [...events]
  let title = session.title ?? null
  let turns = session.turns
  let model = session.model
  let toolCalls = session.toolCalls
  let toolErrors = session.toolErrors
  let updatedAt = session.updatedAt

  if (spoolOverlay) {
    const spoolEvents: NormalizedEvent[] = []
    let spoolTurns = 0
    for (const entry of spoolOverlay.entries) {
      if (entry.kind === 'title' && !title) title = entry.title
      else if (entry.kind === 'turn') spoolTurns++
      else if (entry.kind === 'usage' && entry.model && !model) model = entry.model
      else if (entry.kind === 'event') spoolEvents.push(entry.event)
    }
    if (spoolEvents.length > 0) {
      const seen = new Set(
        mergedEvents.map(
          (e) => `${e.type}|${e.ts}|${e.tool ?? ''}|${e.path ?? ''}|${e.command ?? ''}`,
        ),
      )
      for (const e of spoolEvents) {
        const key = `${e.type}|${e.ts}|${e.tool ?? ''}|${e.path ?? ''}|${e.command ?? ''}`
        if (!seen.has(key)) {
          seen.add(key)
          mergedEvents.push(e)
        }
      }
      if (session.harness === 'cursor') {
        mergedEvents = dedupeCursorEvents(mergedEvents)
      }
    }
    turns = Math.max(turns, spoolTurns)
    const realTools = mergedEvents.filter(
      (e) =>
        !!e.tool &&
        e.type !== 'session_start' &&
        e.type !== 'session_end' &&
        e.tool !== 'afterFileEdit' &&
        !(e.type === 'file_read' && e.loadReason && SYNTHETIC_READ_REASONS.has(e.loadReason)) &&
        !(e.type === 'skill_load' && e.loadReason === 'skill_file_read'),
    )
    toolCalls = Math.max(toolCalls, realTools.length)
    toolErrors = Math.max(
      toolErrors,
      realTools.filter(
        (e) =>
          e.ok === false || (e.exitCode !== undefined && e.exitCode !== null && e.exitCode !== 0),
      ).length,
    )
    const spoolIso = new Date(spoolOverlay.mtimeMs).toISOString()
    if (spoolIso > updatedAt) updatedAt = spoolIso
  }

  const details = summarizeThreadDetails(mergedEvents, snapshotByPath)
  const hasExplicitTitle = !!title
  const displayTitle = title || synthesizeFallbackTitle(session.gitBranch, mergedEvents)
  const searchHaystack = [
    displayTitle,
    session.sessionId,
    session.harness,
    model ?? '',
    session.gitBranch ?? '',
    ...details.allPaths,
    ...details.allPrograms,
  ]
    .join(' ')
    .toLowerCase()

  return {
    sessionId: session.sessionId,
    harness: session.harness,
    model,
    title: displayTitle,
    hasExplicitTitle,
    isLive,
    startedAt: session.startedAt,
    endedAt: isLive ? null : session.endedAt,
    updatedAt,
    durationMs: session.durationMs,
    gitBranch: session.gitBranch,
    gitSha: session.gitSha,
    turns,
    toolCalls,
    toolErrors,
    eagerTokens: session.eagerTokens,
    lazyTokensAvailable: session.lazyTokensAvailable,
    lazyTokensRead: session.lazyTokensRead,
    costUsd: session.costUsd,
    bundleHashStart: session.bundleHashStart,
    bundleHashEnd: session.bundleHashEnd,
    bundleModified: session.bundleModified,
    docReads: details.docReads,
    editedFiles: details.editedFiles,
    shellFailures: details.shellFailures,
    slowCalls: details.slowCalls,
    events: mergedEvents,
    searchHaystack,
  }
}

function buildThreadFromSpoolOnly(
  repoRoot: string,
  spool: LiveSpoolFile,
  snapshotByPath: ReadonlyMap<string, ContextFileSnapshot>,
  gitBranch: string | null,
): TuiThread {
  const events: NormalizedEvent[] = []
  let title: string | null = null
  let model: string | null = null
  let turns = 0
  let toolCalls = 0
  let toolErrors = 0
  let firstTs: string | null = null

  for (const entry of spool.entries as readonly SpoolEntry[]) {
    if (entry.kind === 'title' && !title) {
      title = entry.title
      if (!firstTs && entry.ts) firstTs = entry.ts
    } else if (entry.kind === 'turn') {
      turns++
      if (!firstTs && entry.ts) firstTs = entry.ts
    } else if (entry.kind === 'usage' && entry.model) {
      model = entry.model
    } else if (entry.kind === 'tool_call') {
      toolCalls++
      if (!entry.ok) toolErrors++
    } else if (entry.kind === 'event') {
      events.push(entry.event)
      if (!firstTs) firstTs = entry.event.ts
    }
  }

  const deduped = spool.harness === 'cursor' ? dedupeCursorEvents(events) : events
  const mtimeIso = new Date(spool.mtimeMs).toISOString()
  const startedAt = firstTs ?? mtimeIso
  const syntheticRecord: SessionRecord = {
    sessionId: spool.sessionId,
    repoRoot,
    harness: spool.harness,
    model,
    title,
    startedAt,
    endedAt: null,
    durationMs: Math.max(0, spool.mtimeMs - Date.parse(startedAt)),
    gitSha: null,
    gitBranch,
    turns: Math.max(turns, deduped.length > 0 ? 1 : 0),
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    turn1InputTokens: null,
    costUsd: null,
    bundleHashStart: null,
    bundleHashEnd: null,
    bundleModified: false,
    eagerTokens: 0,
    lazyTokensAvailable: 0,
    lazyTokensRead: 0,
    toolCalls,
    toolErrors,
    preCompacts: 0,
    updatedAt: mtimeIso,
  }
  return buildThreadFromRecord(syntheticRecord, deduped, snapshotByPath, true)
}

/**
 * Loads the live TUI snapshot by merging active `.reeval/sessions-spool/` files with historic
 * `.reeval/sessions.db` rows and the aggregate `SessionsReport`.
 */
export function loadTuiSnapshot(options: {
  cwd: string
  dbPath?: string
  sinceIso?: string
  sinceLabel?: string
  harness?: SessionHarness
  specRef?: string
  nowMs?: number
}): TuiSnapshot {
  const repoRoot = resolveRepoRoot(options.cwd)
  const dbPath = options.dbPath ?? sessionsDbPath(repoRoot)
  const nowMs = options.nowMs ?? Date.now()

  // `buildSessionsReport` also drains pending Cursor spools into SQLite without deleting them.
  const report = buildSessionsReport({
    cwd: repoRoot,
    dbPath,
    ...(options.sinceIso ? { sinceIso: options.sinceIso } : {}),
    ...(options.sinceLabel ? { sinceLabel: options.sinceLabel } : {}),
    ...(options.harness ? { harness: options.harness } : {}),
    ...(options.specRef ? { specRef: options.specRef } : {}),
  })

  const liveSpools = listLiveSpools(repoRoot).filter(
    (s) => !options.harness || s.harness === options.harness,
  )
  const spoolById = new Map(liveSpools.map((s) => [s.sessionId, s]))

  const spec = resolveSpec(repoRoot, options.specRef)
  let sessions: SessionRecord[] = []
  let eventsBySession = new Map<string, NormalizedEvent[]>()
  let snapshotFiles: ContextFileSnapshot[] = []
  let fallbackBranch: string | null = null

  if (existsSync(dbPath)) {
    const db = openSessionsDb(repoRoot, dbPath)
    try {
      sessions = listSessions(db, repoRoot, {
        ...(options.sinceIso ? { sinceIso: options.sinceIso } : {}),
        ...(options.harness ? { harness: options.harness } : {}),
      })
      eventsBySession = listEventsForSessions(
        db,
        sessions.map((s) => s.sessionId),
      )
      const latestHash = readLatestSnapshotHash(db, repoRoot)
      snapshotFiles = latestHash ? readSnapshotFiles(db, repoRoot, latestHash) : []
    } finally {
      db.close()
    }
  }
  if (!snapshotFiles.length) {
    const snap = snapshotContext(repoRoot, spec ? [spec] : loadRepoSpecs(repoRoot))
    snapshotFiles = snap.files
    fallbackBranch = snap.gitBranch
  }
  const snapshotByPath = new Map(snapshotFiles.map((f) => [f.path, f]))

  const active: TuiThread[] = []
  const historic: TuiThread[] = []
  const seenIds = new Set<string>()

  for (const s of sessions) {
    seenIds.add(s.sessionId)
    const spool = spoolById.get(s.sessionId)
    const updatedMs = Date.parse(s.updatedAt)
    const isOpenRecent =
      s.endedAt === null &&
      Number.isFinite(updatedMs) &&
      nowMs - updatedMs <= ACTIVE_SESSION_WINDOW_MS
    const isLive = !!spool || isOpenRecent
    const thread = buildThreadFromRecord(
      s,
      eventsBySession.get(s.sessionId) ?? [],
      snapshotByPath,
      isLive,
      spool,
    )
    if (isLive) active.push(thread)
    else historic.push(thread)
  }

  // Include active spool-only threads (e.g. a brand-new Claude Code session mid-turn before Stop).
  for (const spool of liveSpools) {
    if (seenIds.has(spool.sessionId)) continue
    if (options.sinceIso && spool.mtimeMs < Date.parse(options.sinceIso)) continue
    active.push(buildThreadFromSpoolOnly(repoRoot, spool, snapshotByPath, fallbackBranch))
  }

  active.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  historic.sort((a, b) => b.startedAt.localeCompare(a.startedAt))

  return {
    repoRoot,
    refreshedAt: new Date(nowMs).toISOString(),
    sinceLabel: options.sinceLabel ?? null,
    harnessFilter: options.harness ?? null,
    active,
    historic,
    report,
  }
}

/** Filters threads case-insensitively across title, harness, model, branch, read docs/files, and commands. */
export function filterTuiThreads(threads: readonly TuiThread[], query: string): TuiThread[] {
  const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean)
  if (!tokens.length) return [...threads]
  return threads.filter((t) => tokens.every((tok) => t.searchHaystack.includes(tok)))
}

export function visibleThreads(state: TuiState): {
  active: TuiThread[]
  historic: TuiThread[]
  ordered: TuiThread[]
} {
  const active = filterTuiThreads(state.snapshot.active, state.searchQuery)
  const historic = filterTuiThreads(state.snapshot.historic, state.searchQuery)
  return { active, historic, ordered: [...active, ...historic] }
}

export function createInitialTuiState(snapshot: TuiSnapshot): TuiState {
  const first = snapshot.active[0] ?? snapshot.historic[0] ?? null
  return {
    snapshot,
    tab: 'threads',
    selectedId: first?.sessionId ?? null,
    expandedIds: new Set<string>(),
    searchActive: false,
    searchQuery: '',
    overviewScroll: 0,
    quit: false,
  }
}

export function applyTuiSnapshot(state: TuiState, snapshot: TuiSnapshot): TuiState {
  const next: TuiState = { ...state, snapshot }
  const { ordered } = visibleThreads(next)
  const keepSelection = next.selectedId && ordered.some((t) => t.sessionId === next.selectedId)
  return {
    ...next,
    selectedId: keepSelection ? next.selectedId : (ordered[0]?.sessionId ?? null),
  }
}

/** Pure keyboard state reducer for the live TUI. */
export function reduceTuiKey(state: TuiState, key: TuiKeyEvent): TuiState {
  if (key.ctrl && key.input.toLowerCase() === 'c') {
    return { ...state, quit: true }
  }

  if (state.searchActive) {
    if (key.escape) {
      const cleared: TuiState = { ...state, searchActive: false, searchQuery: '' }
      const { ordered } = visibleThreads(cleared)
      return { ...cleared, selectedId: ordered[0]?.sessionId ?? null }
    }
    if (key.return) {
      return { ...state, searchActive: false }
    }
    if (key.backspace || key.delete) {
      const nextQuery = state.searchQuery.slice(0, -1)
      const next: TuiState = { ...state, searchQuery: nextQuery }
      const { ordered } = visibleThreads(next)
      const keep = next.selectedId && ordered.some((t) => t.sessionId === next.selectedId)
      return { ...next, selectedId: keep ? next.selectedId : (ordered[0]?.sessionId ?? null) }
    }
    if (key.input && !key.ctrl && key.input.length === 1 && key.input >= ' ') {
      const nextQuery = state.searchQuery + key.input
      const next: TuiState = { ...state, searchQuery: nextQuery, tab: 'threads' }
      const { ordered } = visibleThreads(next)
      const keep = next.selectedId && ordered.some((t) => t.sessionId === next.selectedId)
      return { ...next, selectedId: keep ? next.selectedId : (ordered[0]?.sessionId ?? null) }
    }
    return state
  }

  if (key.input === 'q') {
    return { ...state, quit: true }
  }
  if (key.tab) {
    return { ...state, tab: state.tab === 'threads' ? 'overview' : 'threads' }
  }
  if (key.input === '/') {
    return { ...state, tab: 'threads', searchActive: true }
  }
  if (key.escape && state.searchQuery) {
    const cleared: TuiState = { ...state, searchQuery: '' }
    const { ordered } = visibleThreads(cleared)
    return { ...cleared, selectedId: ordered[0]?.sessionId ?? null }
  }

  if (state.tab === 'overview') {
    if (key.downArrow || key.input === 'j') {
      return { ...state, overviewScroll: state.overviewScroll + 1 }
    }
    if (key.upArrow || key.input === 'k') {
      return { ...state, overviewScroll: Math.max(0, state.overviewScroll - 1) }
    }
    return state
  }

  const { ordered } = visibleThreads(state)
  if (!ordered.length) return state
  const currentIdx = Math.max(
    0,
    ordered.findIndex((t) => t.sessionId === state.selectedId),
  )

  if (key.downArrow || key.input === 'j') {
    const nextIdx = Math.min(ordered.length - 1, currentIdx + 1)
    return { ...state, selectedId: ordered[nextIdx]?.sessionId ?? state.selectedId }
  }
  if (key.upArrow || key.input === 'k') {
    const nextIdx = Math.max(0, currentIdx - 1)
    return { ...state, selectedId: ordered[nextIdx]?.sessionId ?? state.selectedId }
  }
  if (key.return || key.input === ' ') {
    const target = ordered[currentIdx]
    if (!target) return state
    const nextExpanded = new Set(state.expandedIds)
    if (nextExpanded.has(target.sessionId)) nextExpanded.delete(target.sessionId)
    else nextExpanded.add(target.sessionId)
    return { ...state, selectedId: target.sessionId, expandedIds: nextExpanded }
  }

  return state
}

const formatNum = (n: number) => n.toLocaleString('en-US')

const formatShortDuration = (ms: number | null): string => {
  if (ms === null || ms < 0) return '—'
  if (ms < 1000) return `${Math.round(ms)}ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`
  return formatDuration(ms)
}

const clip = (text: string, max: number): string =>
  max <= 1 ? '' : text.length > max ? `${text.slice(0, max - 1)}…` : text

export type RenderedLine = {
  text: string
  itemId?: string
}

/** Renders the pinned header lines, scrollable body lines, and footer hint line. */
export function renderTuiFrame(
  state: TuiState,
  columns: number,
  c: Colors,
  pulseFrame = 0,
): { header: string[]; body: RenderedLine[]; footer: string[] } {
  const width = Math.max(40, columns)
  const r = state.snapshot.report
  const { active, historic } = visibleThreads(state)

  // Header: title + pinned compact repo overview + tabs + search bar.
  const scopeParts = [
    state.snapshot.sinceLabel ? `since ${state.snapshot.sinceLabel}` : null,
    state.snapshot.harnessFilter ? `harness=${state.snapshot.harnessFilter}` : null,
  ].filter(Boolean)
  const scope = scopeParts.length ? ` (${scopeParts.join(', ')})` : ''
  const liveDot = pulseFrame % 2 === 0 ? c.green('●') : c.teal('◉')
  const liveBadge =
    state.snapshot.active.length > 0
      ? `  ${liveDot} ${c.green(`${state.snapshot.active.length} live`)}`
      : ''

  const threadsTab =
    state.tab === 'threads'
      ? c.bold(c.brand(`[Threads ${active.length + historic.length}]`))
      : c.muted(` Threads ${active.length + historic.length} `)
  const overviewTab =
    state.tab === 'overview' ? c.bold(c.brand('[Overview]')) : c.muted(' Overview ')

  const eagerSummary = [
    r.contextTokens.medianEagerClaude !== null
      ? `cc ~${formatNum(r.contextTokens.medianEagerClaude)}`
      : null,
    r.contextTokens.medianEagerCursor !== null
      ? `cursor ~${formatNum(r.contextTokens.medianEagerCursor)}`
      : null,
  ]
    .filter(Boolean)
    .join(' / ')

  const topDoc = r.topReadDocs[0]
  const topFail = r.topFailingCommands[0]
  const pinnedLine = [
    c.dim(`Sessions: ${r.totalSessions}`),
    c.dim(`Tools: ${formatNum(r.totalToolCalls)} (${r.totalToolErrors} err)`),
    eagerSummary ? c.dim(`Eager: ${eagerSummary} tok`) : null,
    c.dim(`Lazy avail: ~${formatNum(r.contextTokens.latestLazyAvailable)} tok`),
    r.deadAssets.length > 0 ? c.yellow(`Unread: ${r.deadAssets.length}`) : null,
    topDoc ? c.teal(`Top doc: ${topDoc.path}`) : null,
    topFail ? c.red(`Top fail: ${topFail.program} (${topFail.failures}/${topFail.total})`) : null,
  ]
    .filter(Boolean)
    .join(c.dim(' · '))

  const header: string[] = [
    `${c.bold(c.brand('reeval sessions'))}${c.dim(scope)}${liveBadge}  ${c.dim(state.snapshot.repoRoot)}`,
    `${threadsTab}  ${overviewTab}    ${pinnedLine}`,
  ]

  if (state.searchActive || state.searchQuery) {
    const cursor = state.searchActive ? c.brand('▏') : ''
    const matchInfo = c.dim(
      ` (${active.length + historic.length}/${state.snapshot.active.length + state.snapshot.historic.length})`,
    )
    header.push(`${c.bold(c.teal('/'))} ${state.searchQuery}${cursor}${matchInfo}`)
  } else {
    header.push(c.dim('─'.repeat(Math.min(width, 120))))
  }

  const body: RenderedLine[] =
    state.tab === 'overview'
      ? renderOverviewLines(r, c)
      : renderThreadsLines(state, active, historic, width, c, pulseFrame)

  const footer = [
    state.searchActive
      ? c.dim('Type to filter  ·  Enter confirm  ·  Esc clear  ·  Ctrl+C quit')
      : c.dim(
          '↑/↓ j/k navigate  ·  Enter/Space expand  ·  / search  ·  Tab overview  ·  r refresh  ·  q quit',
        ),
  ]

  return { header, body, footer }
}

function renderThreadsLines(
  state: TuiState,
  active: readonly TuiThread[],
  historic: readonly TuiThread[],
  width: number,
  c: Colors,
  pulseFrame: number,
): RenderedLine[] {
  const lines: RenderedLine[] = []

  if (!active.length && !historic.length) {
    lines.push({
      text: state.searchQuery
        ? c.muted(`No threads match "${state.searchQuery}". Press Esc to clear.`)
        : c.muted(
            'No sessions recorded yet. Start a Claude Code or Cursor session to stream live.',
          ),
    })
    return lines
  }

  const renderSection = (label: string, items: readonly TuiThread[], liveSection: boolean) => {
    if (!items.length) return
    const dot = liveSection ? (pulseFrame % 2 === 0 ? c.green('● ') : c.teal('◉ ')) : ''
    lines.push({ text: `${dot}${c.bold(liveSection ? c.green(label) : c.muted(label))}` })
    for (const t of items) {
      const selected = t.sessionId === state.selectedId
      const expanded = state.expandedIds.has(t.sessionId)
      const pointer = selected ? c.brand('›') : ' '
      const caret = expanded ? '▾' : '▸'
      const harnessBadge = t.harness === 'claude-code' ? c.orange('[claude]') : c.blue('[cursor]')
      const liveTag = t.isLive ? ` ${c.green('LIVE')}` : ''
      const errTag = t.toolErrors > 0 ? c.red(` ${t.toolErrors}err`) : ''
      const slowTag = t.slowCalls.length > 0 ? c.yellow(` ${t.slowCalls.length}slow`) : ''
      const modTag = t.bundleModified ? c.yellow(' bundle*') : ''
      const meta = [
        `${t.turns}t`,
        `${t.toolCalls} tools`,
        formatShortDuration(t.durationMs),
        t.lazyTokensRead > 0 ? `~${formatNum(t.lazyTokensRead)} lazy` : null,
      ]
        .filter(Boolean)
        .join(' · ')
      const titleBudget = Math.max(18, width - 54)
      const titleText = clip(t.title, titleBudget)
      const rowText = `${pointer} ${c.dim(caret)} ${harnessBadge}${liveTag} ${selected ? c.bold(titleText) : titleText}  ${c.dim(meta)}${errTag}${slowTag}${modTag}`
      lines.push({ text: rowText, itemId: t.sessionId })

      if (expanded) {
        lines.push(...renderExpandedThread(t, width, c))
      }
    }
    lines.push({ text: '' })
  }

  renderSection(`ACTIVE (${active.length})`, active, true)
  renderSection(`HISTORIC (${historic.length})`, historic, false)

  if (lines.at(-1)?.text === '') lines.pop()
  return lines
}

function renderExpandedThread(t: TuiThread, width: number, c: Colors): RenderedLine[] {
  const out: RenderedLine[] = []
  const pad = '      '
  const idShort = t.sessionId.slice(0, 12)
  const branchInfo = t.gitBranch
    ? `${t.gitBranch}${t.gitSha ? `@${t.gitSha.slice(0, 7)}` : ''}`
    : (t.gitSha?.slice(0, 7) ?? '—')
  const costStr = t.costUsd !== null ? `  |  Cost: $${t.costUsd.toFixed(4)}` : ''
  out.push({
    text: `${pad}${c.dim(`ID: ${idShort}  |  Model: ${t.model ?? '(unknown)'}  |  Branch: ${branchInfo}${costStr}`)}`,
    itemId: t.sessionId,
  })
  out.push({
    text: `${pad}${c.dim(`Tokens: eager ~${formatNum(t.eagerTokens)}  |  lazy read ~${formatNum(t.lazyTokensRead)} / ~${formatNum(t.lazyTokensAvailable)} avail${t.bundleHashStart ? `  |  Bundle: ${t.bundleHashStart.slice(0, 8)}${t.bundleModified ? ' (modified!)' : ''}` : ''}`)}`,
    itemId: t.sessionId,
  })

  if (t.docReads.length > 0) {
    const docs = t.docReads
      .slice(0, 5)
      .map(
        (d) =>
          `${d.isSkill ? c.teal(d.path) : d.path} (${d.reads}x${d.estTokens > 0 ? `, ~${formatNum(d.estTokens)}t` : ''})`,
      )
      .join(', ')
    out.push({
      text: `${pad}${c.bold('Docs/Skills:')} ${docs}${t.docReads.length > 5 ? c.dim(` +${t.docReads.length - 5} more`) : ''}`,
      itemId: t.sessionId,
    })
  }

  if (t.shellFailures.length > 0) {
    const fails = t.shellFailures
      .slice(0, 4)
      .map((f) => `${c.red(f.program)}${f.exitCode !== null ? ` (exit ${f.exitCode})` : ''}`)
      .join(', ')
    out.push({ text: `${pad}${c.bold(c.red('Shell failures:'))} ${fails}`, itemId: t.sessionId })
  }

  if (t.slowCalls.length > 0) {
    const slows = t.slowCalls
      .slice(0, 4)
      .map((s) => `${c.yellow(formatShortDuration(s.durationMs))} ${s.tool}(${s.label})`)
      .join(', ')
    out.push({ text: `${pad}${c.bold(c.yellow('Slow calls:'))} ${slows}`, itemId: t.sessionId })
  }

  const timeline = t.events.filter(
    (e) =>
      e.type !== 'session_start' &&
      e.type !== 'session_end' &&
      e.loadReason !== 'frontmatter_always_apply' &&
      !(e.type === 'skill_load' && e.loadReason === 'skill_file_read'),
  )
  if (timeline.length > 0) {
    out.push({
      text: `${pad}${c.dim(`Timeline (${timeline.length} events):`)}`,
      itemId: t.sessionId,
    })
    const shown = timeline.slice(-8)
    const startMs = Date.parse(t.startedAt)
    for (const e of shown) {
      const eMs = Date.parse(e.ts)
      const rel =
        Number.isFinite(startMs) && Number.isFinite(eMs) && eMs >= startMs
          ? `+${formatShortDuration(eMs - startMs)}`.padStart(7)
          : '       '
      const failed =
        e.ok === false || (e.exitCode !== undefined && e.exitCode !== null && e.exitCode !== 0)
      const status = failed ? c.red('✗') : c.green('✓')
      const detail =
        e.type === 'shell_exec'
          ? `${e.program ?? 'shell'}  ${c.dim(clip(e.command ?? '', Math.max(20, width - 48)))}`
          : e.path
            ? `${e.tool ?? e.type}  ${e.path}${e.estTokens ? c.dim(` (~${formatNum(e.estTokens)}t)`) : ''}`
            : e.skillName
              ? `skill:${e.skillName}`
              : (e.tool ?? e.type)
      const dur =
        e.durationMs !== undefined && e.durationMs >= 500
          ? c.dim(` [${formatShortDuration(e.durationMs)}]`)
          : ''
      out.push({ text: `${pad}  ${c.dim(rel)} ${status} ${detail}${dur}`, itemId: t.sessionId })
    }
    if (timeline.length > shown.length) {
      out.push({
        text: `${pad}  ${c.dim(`… ${timeline.length - shown.length} earlier events`)}`,
        itemId: t.sessionId,
      })
    }
  }
  return out
}

function renderOverviewLines(r: SessionsReport, c: Colors): RenderedLine[] {
  const lines: RenderedLine[] = []
  const push = (text: string) => lines.push({ text })

  if (r.totalSessions === 0) {
    push(c.muted('No sessions recorded yet. Run `reeval sessions init` to install hooks.'))
    return lines
  }

  const cc = r.harnessSplit['claude-code']
  const cur = r.harnessSplit.cursor
  push(c.bold(c.brand('Overview')))
  push(
    `  Sessions:       ${r.totalSessions}  (claude-code: ${cc.count} [${cc.pct}%], cursor: ${cur.count} [${cur.pct}%])`,
  )
  push(
    `  Median turns:   ${r.medianTurns}${r.medianDurationMs !== null ? `  |  Median active duration: ${formatDuration(r.medianDurationMs)}` : ''}`,
  )
  push(
    `  Tool calls:     ${formatNum(r.totalToolCalls)}  (${plural(r.totalToolErrors, 'error')}, ${r.toolErrorRatePct}%)${r.totalCostUsd !== null ? `  |  Cost: $${r.totalCostUsd.toFixed(3)}` : ''}`,
  )
  if (r.models.length > 0) {
    push(`  Models:         ${r.models.map((m) => `${m.model} (${m.sessions})`).join(', ')}`)
  }

  if (r.toolBreakdown.length > 0 || r.topShellPrograms.length > 0) {
    push('')
    push(c.bold(c.brand('Tool breakdown')))
    if (r.toolBreakdown.length > 0) {
      push(
        `  Tools:          ${r.toolBreakdown.map((t) => `${t.tool}: ${t.calls}${t.errors > 0 ? c.red(` (${t.errors} err)`) : ''}`).join(', ')}`,
      )
    }
    if (r.topShellPrograms.length > 0) {
      push(
        `  Shell programs: ${r.topShellPrograms.map((p) => `${p.program}: ${p.calls}${p.errors > 0 ? c.red(` (${p.errors} err)`) : ''}`).join(', ')}`,
      )
    }
  }

  const eagerParts = [
    r.contextTokens.medianEagerClaude !== null
      ? `claude-code ~${formatNum(r.contextTokens.medianEagerClaude)} tok`
      : null,
    r.contextTokens.medianEagerCursor !== null
      ? `cursor ~${formatNum(r.contextTokens.medianEagerCursor)} tok`
      : null,
  ].filter(Boolean)
  push('')
  push(c.bold(c.brand('Context tokens (eager vs lazy)')))
  push(`  Eager at start: ${eagerParts.join('  |  ') || '0 tok'}`)
  push(
    `  Lazy available: ~${formatNum(r.contextTokens.latestLazyAvailable)} tok  |  Lazy read: median ~${formatNum(r.contextTokens.medianLazyRead)} tok (max ~${formatNum(r.contextTokens.maxLazyRead)} tok)`,
  )
  push(
    `  Bundle hashes:  ${r.contextTokens.distinctBundleHashes} distinct  |  Mid-session edits: ${r.contextTokens.midSessionBundleEdits}`,
  )

  if (r.topReadDocs.length > 0) {
    push('')
    push(c.bold(c.brand('Top-read docs & skills')))
    for (const d of r.topReadDocs) {
      const tok = d.estTokensTotal > 0 ? c.dim(`  ~${formatNum(d.estTokensTotal)} tok`) : ''
      push(
        `  ${d.path.padEnd(44)} ${String(d.reads).padStart(3)} ${d.reads === 1 ? 'read ' : 'reads'}  ${d.sessions}/${r.totalSessions} (${d.sessionPct}%)${tok}`,
      )
    }
  }

  if (r.deadAssets.length > 0) {
    push('')
    const heading =
      r.totalSessions < 5
        ? `Unread rules & skills (0 reads across ${plural(r.totalSessions, 'session')} — small sample)`
        : `Dead rules & skills (0 reads across ${plural(r.totalSessions, 'session')})`
    push(c.bold(c.yellow(heading)))
    for (const a of r.deadAssets.slice(0, 10)) {
      push(`  ${a.path.padEnd(44)} ${c.dim(`[${a.kind}]`)}  ~${formatNum(a.lazyTokens)} tok`)
    }
    if (r.deadAssets.length > 10) push(c.dim(`  … and ${r.deadAssets.length - 10} more`))
  }

  if (r.topFailingCommands.length > 0) {
    push('')
    push(c.bold(c.red('Top failing shell commands')))
    for (const f of r.topFailingCommands) {
      push(`  ${f.program.padEnd(28)} ${f.failures}/${f.total} failed (${f.failureRatePct}%)`)
    }
  }

  if (r.slowToolCalls.length > 0) {
    push('')
    push(c.bold(c.yellow('Slow tool calls (>= 10s)')))
    for (const s of r.slowToolCalls) {
      const name = s.label !== s.tool ? `${s.tool} (${s.label})` : s.tool
      push(
        `  ${formatShortDuration(s.durationMs).padStart(7)}  ${name.padEnd(36)} ${c.dim(`[${s.sessionId.slice(0, 12)}]`)}${s.ok === false ? c.red(' (failed)') : ''}`,
      )
    }
  }

  if (r.thrashFiles.length > 0) {
    push('')
    push(c.bold(c.brand('Most re-edited files (thrash)')))
    for (const f of r.thrashFiles) {
      push(
        `  ${f.path.padEnd(44)} max ${plural(f.maxEditsInSession, 'edit')}/session (${f.totalEdits} total)`,
      )
    }
  }

  return lines
}

/** Slices `lines` to fit `height`, keeping the selected `itemId` visible in the viewport. */
export function sliceViewport(
  lines: readonly RenderedLine[],
  selectedId: string | null,
  height: number,
  explicitScroll = 0,
): RenderedLine[] {
  if (lines.length <= height) return [...lines]
  const cap = Math.max(1, height)
  let start = Math.max(0, Math.min(explicitScroll, lines.length - cap))
  if (selectedId) {
    const first = lines.findIndex((l) => l.itemId === selectedId)
    if (first >= 0) {
      let last = first
      while (last + 1 < lines.length && lines[last + 1]?.itemId === selectedId) last++
      if (last - first + 1 >= cap) {
        start = first
      } else if (first < start) {
        start = Math.max(0, first - 1)
      } else if (last >= start + cap) {
        start = Math.max(0, last - cap + 1)
      }
    }
  }
  return lines.slice(start, start + cap)
}
