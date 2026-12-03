// Pure view model, reducer, search filter, and line renderer for the interactive
// `reeval sessions report` live TUI. Zero React/Ink imports so it is fast and unit-testable.
import { existsSync } from 'node:fs'
import { formatDuration, plural } from '../text.ts'
import { type Colors, stripAnsi } from '../ui/colors.ts'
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
const IDLE_DIVIDER_MIN_MS = 5_000
const INLINE_TIMELINE_PREVIEW = 6
const INLINE_UNREAD_CAP = 5
const DETAIL_UNREAD_CAP = 3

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
  skillName?: string
}

export type TuiContextItem = {
  path: string
  status: 'eager' | 'read' | 'unread'
  reads: number
  estTokens: number
}

export type TuiSkillItem = {
  name: string
  path?: string
  status: 'read' | 'unread'
  reads: number
  estTokens: number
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
  contextItems: TuiContextItem[]
  skillItems: TuiSkillItem[]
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
export type OverviewSectionId = 'tools' | 'docs' | 'shell' | 'unread'
export type OverviewToolsSort = 'calls' | 'errors' | 'duration'
export type OverviewDocsSort = 'reads' | 'tokens' | 'sessions'
export type OverviewShellSort = 'calls' | 'errors' | 'duration'
export type OverviewUnreadSort = 'tokens' | 'path'

export type OverviewSortState = {
  tools: OverviewToolsSort
  docs: OverviewDocsSort
  shell: OverviewShellSort
  unread: OverviewUnreadSort
}

export type TuiState = {
  snapshot: TuiSnapshot
  tab: TuiTab
  selectedId: string | null
  expandedIds: Set<string>
  /** When non-null on the Threads tab, renders the focused full scrollable timeline view. */
  detailSessionId: string | null
  timelineCursor: number
  timelineScroll: number
  /** Entry indices expanded inline inside the full scrollable timeline view. */
  timelineExpandedIndices: Set<number>
  searchActive: boolean
  searchQuery: string
  overviewSelectedKey: string | null
  overviewExpandedKeys: Set<string>
  overviewSort: OverviewSortState
  overviewScroll: number
  quit: boolean
}

export type TuiKeyEvent = {
  input: string
  upArrow?: boolean
  downArrow?: boolean
  leftArrow?: boolean
  rightArrow?: boolean
  pageUp?: boolean
  pageDown?: boolean
  return?: boolean
  escape?: boolean
  backspace?: boolean
  delete?: boolean
  tab?: boolean
  ctrl?: boolean
  /** Optional viewport page size for PageUp/PageDown scrolling. */
  pageSize?: number
}

export type TimelineEntry =
  | { kind: 'turn_divider'; turn: number; ts: string; idleMs: number | null }
  | { kind: 'event'; event: NormalizedEvent; eventIndex: number }

export type OverviewToolRow = {
  key: string
  tool: string
  calls: number
  errors: number
  errorRatePct: number
  avgDurationMs: number | null
  maxDurationMs: number | null
  sessions: number
  slowestSample: { label: string; durationMs: number; sessionId: string } | null
}

export type OverviewDocRow = {
  key: string
  path: string
  kind: string
  reads: number
  estTokensTotal: number
  sessions: number
  sessionPct: number
}

export type OverviewShellRow = {
  key: string
  program: string
  calls: number
  errors: number
  failureRatePct: number
  avgDurationMs: number | null
  maxDurationMs: number | null
  sampleCommand: string
  sessions: number
}

export type OverviewUnreadRow = {
  key: string
  path: string
  kind: string
  lazyTokens: number
  eagerTokensClaude: number
  eagerTokensCursor: number
}

export type OverviewTables = {
  tools: OverviewToolRow[]
  docs: OverviewDocRow[]
  shell: OverviewShellRow[]
  unread: OverviewUnreadRow[]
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

function isRealToolEvent(e: NormalizedEvent): boolean {
  return (
    !!e.tool &&
    e.type !== 'session_start' &&
    e.type !== 'session_end' &&
    e.type !== 'turn_start' &&
    e.tool !== 'afterFileEdit' &&
    !(e.type === 'file_read' && e.loadReason && SYNTHETIC_READ_REASONS.has(e.loadReason)) &&
    !(e.type === 'skill_load' && e.loadReason === 'skill_file_read')
  )
}

function isEventFailed(e: NormalizedEvent): boolean {
  return e.ok === false || (e.exitCode !== undefined && e.exitCode !== null && e.exitCode !== 0)
}

const TOOL_DISPLAY_ALIASES: Record<string, string> = {
  read: 'read',
  read_file: 'read',
  readfile: 'read',
  view_file: 'read',
  view: 'read',
  cat: 'read',
  notebookread: 'read',
  file_read: 'read',
  edit: 'edit',
  edit_file: 'edit',
  editfile: 'edit',
  strreplace: 'edit',
  str_replace: 'edit',
  search_replace: 'edit',
  multiedit: 'edit',
  multi_edit: 'edit',
  patch: 'edit',
  apply_patch: 'edit',
  afterfileedit: 'edit',
  file_edit: 'edit',
  write: 'write',
  write_file: 'write',
  writefile: 'write',
  create_file: 'write',
  delete: 'delete',
  delete_file: 'delete',
  shell: 'shell',
  aftershellexecution: 'shell',
  shell_exec: 'shell',
  run_terminal_cmd: 'shell',
  run_command: 'shell',
  execute_command: 'shell',
  terminal: 'shell',
  exec: 'shell',
  bash: 'bash',
  grep: 'grep',
  rg: 'grep',
  ripgrep: 'grep',
  grep_search: 'grep',
  ripgrep_search: 'grep',
  codebase_search: 'codebase_search',
  semantic_search: 'codebase_search',
  glob: 'glob',
  find_files: 'glob',
  file_search: 'glob',
  list_dir: 'list_dir',
  ls: 'list_dir',
  skill: 'skill',
  load_skill: 'skill',
  skill_load: 'skill',
  websearch: 'web_search',
  web_search: 'web_search',
  webfetch: 'web_fetch',
  web_fetch: 'web_fetch',
  fetch: 'web_fetch',
  task: 'task',
  agent: 'task',
  subagent: 'task',
  todowrite: 'todo_write',
  todo_write: 'todo_write',
  notebookedit: 'notebook_edit',
  notebook_edit: 'notebook_edit',
  askuserquestion: 'ask_question',
  ask_question: 'ask_question',
  tool_call: 'tool',
}

/** Normalizes any raw tool name or event type into a consistent lowercase display name. */
export function normalizeToolDisplayName(
  rawTool: string | undefined,
  eventType?: NormalizedEvent['type'],
): string {
  const candidate = (rawTool ?? eventType ?? 'tool').trim()
  if (!candidate) return 'tool'
  const lower = candidate.toLowerCase()
  const direct = TOOL_DISPLAY_ALIASES[lower]
  if (direct) return direct
  // Preserve structured MCP / namespaced labels as lowercase; convert PascalCase/camelCase to snake_case.
  if (candidate.includes(':') || candidate.includes('__') || candidate.includes('/')) {
    return lower
  }
  const snake = candidate
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .replace(/[\s-]+/g, '_')
    .toLowerCase()
  return TOOL_DISPLAY_ALIASES[snake] ?? snake
}

function displayToolName(e: NormalizedEvent): string {
  return normalizeToolDisplayName(e.tool, e.type)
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
  allDetails: string[]
} {
  const docMap = new Map<string, TuiDocRead>()
  const editMap = new Map<string, number>()
  const shellFailures: TuiShellFailure[] = []
  const slowCalls: TuiSlowCall[] = []
  const allPaths = new Set<string>()
  const allPrograms = new Set<string>()
  const allDetails = new Set<string>()

  for (const e of events) {
    if (e.path) allPaths.add(e.path)
    if (e.detail) allDetails.add(e.detail)
    const failed = isEventFailed(e)

    if (e.type === 'file_read' && e.path) {
      const snapFile = snapshotByPath.get(e.path)
      const isContext = !!snapFile || e.isLazyDoc || !!e.skillName || isRepoLocalMarkdown(e.path)
      if (
        isContext &&
        e.loadReason !== 'frontmatter_always_apply' &&
        e.loadReason !== 'attachment'
      ) {
        const isSkill = !!e.skillName || snapFile?.kind === 'skill'
        const skillName = e.skillName ?? snapFile?.skillName
        const cur = docMap.get(e.path) ?? {
          path: e.path,
          reads: 0,
          estTokens: 0,
          isSkill,
          ...(skillName ? { skillName } : {}),
        }
        cur.reads++
        cur.estTokens += e.estTokens ?? 0
        docMap.set(e.path, cur)
      }
    } else if (e.type === 'skill_load' && e.skillName && !e.path) {
      const key = `skill:${e.skillName}`
      const cur = docMap.get(key) ?? {
        path: key,
        reads: 0,
        estTokens: 0,
        isSkill: true,
        skillName: e.skillName,
      }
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

    if (
      isRealToolEvent(e) &&
      e.tool &&
      e.durationMs !== undefined &&
      e.durationMs >= SLOW_TOOL_MS
    ) {
      const toolName = displayToolName(e)
      const label =
        e.type === 'shell_exec'
          ? e.command
            ? summarizeShellProgram(e.command)
            : e.program || toolName
          : (e.type === 'file_read' || e.type === 'file_edit') && e.path
            ? e.path
            : e.type === 'skill_load' && e.skillName
              ? e.skillName
              : e.detail
                ? e.detail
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
    allDetails: [...allDetails],
  }
}

function isContextFileRelevantToHarness(f: ContextFileSnapshot, harness: SessionHarness): boolean {
  const lower = f.path.toLowerCase()
  if (harness === 'claude-code') {
    if (lower.startsWith('.cursor/') || lower === '.cursorrules') return false
    return true
  }
  if (
    lower.startsWith('.claude/rules/') ||
    lower === 'claude.md' ||
    lower === '.claude/claude.md'
  ) {
    return false
  }
  return true
}

function buildThreadContextAndSkills(
  harness: SessionHarness,
  docReads: readonly TuiDocRead[],
  snapshotByPath: ReadonlyMap<string, ContextFileSnapshot>,
): { contextItems: TuiContextItem[]; skillItems: TuiSkillItem[] } {
  const readByPath = new Map<string, TuiDocRead>()
  const readSkillByName = new Map<string, TuiDocRead>()
  for (const d of docReads) {
    if (d.isSkill) {
      const name = d.skillName ?? d.path
      const prev = readSkillByName.get(name)
      if (prev) {
        readSkillByName.set(name, {
          ...prev,
          reads: prev.reads + d.reads,
          estTokens: Math.max(prev.estTokens, d.estTokens),
        })
      } else {
        readSkillByName.set(name, d)
      }
    } else {
      readByPath.set(d.path, d)
    }
  }

  const contextByPath = new Map<string, TuiContextItem>()
  const skillByName = new Map<string, TuiSkillItem>()

  for (const snap of snapshotByPath.values()) {
    if (snap.kind === 'mcp') continue
    if (snap.kind === 'skill') {
      const name = snap.skillName ?? snap.path
      const read = readSkillByName.get(name)
      if (read) {
        skillByName.set(name, {
          name,
          path: snap.path,
          status: 'read',
          reads: read.reads,
          estTokens: read.estTokens > 0 ? read.estTokens : snap.lazyTokens,
        })
      } else if (!skillByName.has(name)) {
        skillByName.set(name, {
          name,
          path: snap.path,
          status: 'unread',
          reads: 0,
          estTokens: snap.lazyTokens,
        })
      }
      continue
    }

    const eagerTok = harness === 'claude-code' ? snap.eagerTokensClaude : snap.eagerTokensCursor
    const read = readByPath.get(snap.path)
    if (eagerTok > 0) {
      contextByPath.set(snap.path, {
        path: snap.path,
        status: 'eager',
        reads: read?.reads ?? 0,
        estTokens: eagerTok,
      })
    } else if (read) {
      contextByPath.set(snap.path, {
        path: snap.path,
        status: 'read',
        reads: read.reads,
        estTokens: read.estTokens > 0 ? read.estTokens : snap.lazyTokens,
      })
    } else if (snap.lazyTokens > 0 && isContextFileRelevantToHarness(snap, harness)) {
      contextByPath.set(snap.path, {
        path: snap.path,
        status: 'unread',
        reads: 0,
        estTokens: snap.lazyTokens,
      })
    }
  }

  // Include any non-snapshot repo markdown docs read during the session (e.g. README.md).
  for (const d of readByPath.values()) {
    if (!contextByPath.has(d.path)) {
      contextByPath.set(d.path, {
        path: d.path,
        status: 'read',
        reads: d.reads,
        estTokens: d.estTokens,
      })
    }
  }

  // Include any invoked skills not present in the snapshot.
  for (const [name, d] of readSkillByName.entries()) {
    if (!skillByName.has(name)) {
      skillByName.set(name, {
        name,
        ...(d.path && !d.path.startsWith('skill:') ? { path: d.path } : {}),
        status: 'read',
        reads: d.reads,
        estTokens: d.estTokens,
      })
    }
  }

  const contextOrder: Record<TuiContextItem['status'], number> = { eager: 0, read: 1, unread: 2 }
  const contextItems = [...contextByPath.values()].sort(
    (a, b) =>
      contextOrder[a.status] - contextOrder[b.status] ||
      b.reads - a.reads ||
      b.estTokens - a.estTokens ||
      a.path.localeCompare(b.path),
  )

  const skillOrder: Record<TuiSkillItem['status'], number> = { read: 0, unread: 1 }
  const skillItems = [...skillByName.values()].sort(
    (a, b) =>
      skillOrder[a.status] - skillOrder[b.status] ||
      b.reads - a.reads ||
      b.estTokens - a.estTokens ||
      a.name.localeCompare(b.name),
  )

  return { contextItems, skillItems }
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
    let overlayTurn = mergedEvents.reduce((m, e) => Math.max(m, e.turn ?? 0), 0)
    for (const entry of spoolOverlay.entries) {
      if (entry.kind === 'title' && !title) title = entry.title
      else if (entry.kind === 'turn') {
        spoolTurns++
        overlayTurn++
        if (entry.ts) {
          spoolEvents.push({ type: 'turn_start', ts: entry.ts, turn: overlayTurn })
        }
      } else if (entry.kind === 'usage' && entry.model && !model) model = entry.model
      else if (entry.kind === 'event') {
        spoolEvents.push({
          ...entry.event,
          turn: entry.event.turn ?? Math.max(overlayTurn, 1),
        })
      }
    }
    if (spoolEvents.length > 0) {
      const seen = new Set(
        mergedEvents.map(
          (e) =>
            `${e.type}|${e.ts}|${e.tool ?? ''}|${e.path ?? ''}|${e.command ?? ''}|${e.detail ?? ''}`,
        ),
      )
      for (const e of spoolEvents) {
        const key = `${e.type}|${e.ts}|${e.tool ?? ''}|${e.path ?? ''}|${e.command ?? ''}|${e.detail ?? ''}`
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
    const realTools = mergedEvents.filter(isRealToolEvent)
    toolCalls = Math.max(toolCalls, realTools.length)
    toolErrors = Math.max(toolErrors, realTools.filter(isEventFailed).length)
    const spoolIso = new Date(spoolOverlay.mtimeMs).toISOString()
    if (spoolIso > updatedAt) updatedAt = spoolIso
  }

  const details = summarizeThreadDetails(mergedEvents, snapshotByPath)
  const { contextItems, skillItems } = buildThreadContextAndSkills(
    session.harness,
    details.docReads,
    snapshotByPath,
  )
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
    ...details.allDetails,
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
    contextItems,
    skillItems,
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
      if (entry.ts) events.push({ type: 'turn_start', ts: entry.ts, turn: turns })
    } else if (entry.kind === 'usage' && entry.model) {
      model = entry.model
    } else if (entry.kind === 'tool_call') {
      toolCalls++
      if (!entry.ok) toolErrors++
    } else if (entry.kind === 'event') {
      events.push({ ...entry.event, turn: entry.event.turn ?? Math.max(turns, 1) })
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

/** Builds ordered timeline entries for a thread, inserting turn dividers between turns. */
export function buildTimelineEntries(t: TuiThread): TimelineEntry[] {
  const entries: TimelineEntry[] = []
  let currentTurn = 1
  let lastActivityMs: number | null = null
  let sawSessionEnd = false
  let sawAnyEvent = false
  let eventIndex = 0

  const pushDivider = (turn: number, ts: string) => {
    const startMs = Date.parse(ts)
    const idleMs =
      lastActivityMs !== null && Number.isFinite(startMs) && startMs >= lastActivityMs
        ? startMs - lastActivityMs
        : null
    entries.push({ kind: 'turn_divider', turn, ts, idleMs })
    currentTurn = turn
    sawSessionEnd = false
  }

  for (const e of t.events) {
    if (e.type === 'session_start') continue
    if (e.type === 'session_end') {
      const endMs = Date.parse(e.ts)
      if (Number.isFinite(endMs)) {
        lastActivityMs = lastActivityMs !== null ? Math.max(lastActivityMs, endMs) : endMs
      }
      sawSessionEnd = true
      continue
    }
    if (e.type === 'turn_start') {
      const turnNum = e.turn ?? currentTurn + 1
      if (sawAnyEvent && turnNum > currentTurn) {
        pushDivider(turnNum, e.ts)
      } else if (turnNum > currentTurn) {
        currentTurn = turnNum
      }
      continue
    }
    if (
      e.loadReason === 'frontmatter_always_apply' ||
      (e.type === 'skill_load' && e.loadReason === 'skill_file_read')
    ) {
      continue
    }

    if (sawAnyEvent) {
      if (e.turn !== undefined && e.turn > currentTurn) {
        pushDivider(e.turn, e.ts)
      } else if (sawSessionEnd) {
        pushDivider(currentTurn + 1, e.ts)
      }
    } else if (e.turn !== undefined && e.turn > 1) {
      currentTurn = e.turn
    }

    entries.push({ kind: 'event', event: e, eventIndex: eventIndex++ })
    sawAnyEvent = true
    sawSessionEnd = false
    const eMs = Date.parse(e.ts)
    if (Number.isFinite(eMs)) {
      const endMs = eMs + (e.durationMs ?? 0)
      lastActivityMs = lastActivityMs !== null ? Math.max(lastActivityMs, endMs) : endMs
    }
  }

  return entries
}

/** Builds structured Overview tables directly from snapshot threads + aggregate report. */
export function buildOverviewTables(
  snapshot: TuiSnapshot,
  sort: OverviewSortState,
): OverviewTables {
  const allThreads = [...snapshot.active, ...snapshot.historic]
  const totalSessions = Math.max(snapshot.report.totalSessions, allThreads.length)

  const toolMap = new Map<
    string,
    {
      calls: number
      errors: number
      durSum: number
      durCount: number
      maxDur: number | null
      sessions: Set<string>
      slowestSample: { label: string; durationMs: number; sessionId: string } | null
    }
  >()
  const shellMap = new Map<
    string,
    {
      calls: number
      errors: number
      durSum: number
      durCount: number
      maxDur: number | null
      sampleCommand: string
      sessions: Set<string>
    }
  >()

  for (const t of allThreads) {
    for (const e of t.events) {
      const failed = isEventFailed(e)
      if (isRealToolEvent(e) && e.tool) {
        const name = displayToolName(e)
        const cur = toolMap.get(name) ?? {
          calls: 0,
          errors: 0,
          durSum: 0,
          durCount: 0,
          maxDur: null,
          sessions: new Set<string>(),
          slowestSample: null,
        }
        cur.calls++
        if (failed) cur.errors++
        cur.sessions.add(t.sessionId)
        if (e.durationMs !== undefined && e.durationMs >= 0) {
          cur.durSum += e.durationMs
          cur.durCount++
          if (cur.maxDur === null || e.durationMs > cur.maxDur) {
            cur.maxDur = e.durationMs
            const label =
              e.type === 'shell_exec'
                ? e.command
                  ? summarizeShellProgram(e.command)
                  : e.program || name
                : (e.path ?? e.detail ?? e.skillName ?? name)
            cur.slowestSample = { label, durationMs: e.durationMs, sessionId: t.sessionId }
          }
        }
        toolMap.set(name, cur)
      }

      if (e.type === 'shell_exec') {
        const prog = e.command ? summarizeShellProgram(e.command) : e.program || '(shell)'
        const cur = shellMap.get(prog) ?? {
          calls: 0,
          errors: 0,
          durSum: 0,
          durCount: 0,
          maxDur: null,
          sampleCommand: e.command ?? prog,
          sessions: new Set<string>(),
        }
        cur.calls++
        if (failed) {
          cur.errors++
          if (e.command) cur.sampleCommand = e.command
        }
        cur.sessions.add(t.sessionId)
        if (e.durationMs !== undefined && e.durationMs >= 0) {
          cur.durSum += e.durationMs
          cur.durCount++
          if (cur.maxDur === null || e.durationMs > cur.maxDur) cur.maxDur = e.durationMs
        }
        shellMap.set(prog, cur)
      }
    }
  }

  // Fallback to report breakdown if threads have no hydrated events.
  if (toolMap.size === 0) {
    for (const tb of snapshot.report.toolBreakdown) {
      const normalized = normalizeToolDisplayName(tb.tool)
      const prev = toolMap.get(normalized) ?? {
        calls: 0,
        errors: 0,
        durSum: 0,
        durCount: 0,
        maxDur: null,
        sessions: new Set<string>(),
        slowestSample: null,
      }
      prev.calls += tb.calls
      prev.errors += tb.errors
      toolMap.set(normalized, prev)
    }
  }

  const pct1 = (part: number, whole: number) =>
    whole > 0 ? Math.round((part / whole) * 1000) / 10 : 0

  const tools: OverviewToolRow[] = [...toolMap.entries()].map(([tool, s]) => ({
    key: `tool:${tool}`,
    tool,
    calls: s.calls,
    errors: s.errors,
    errorRatePct: pct1(s.errors, s.calls),
    avgDurationMs: s.durCount > 0 ? Math.round(s.durSum / s.durCount) : null,
    maxDurationMs: s.maxDur,
    sessions: s.sessions.size,
    slowestSample: s.slowestSample,
  }))
  tools.sort((a, b) => {
    if (sort.tools === 'errors') {
      return b.errors - a.errors || b.calls - a.calls || a.tool.localeCompare(b.tool)
    }
    if (sort.tools === 'duration') {
      return (
        (b.maxDurationMs ?? -1) - (a.maxDurationMs ?? -1) ||
        (b.avgDurationMs ?? -1) - (a.avgDurationMs ?? -1) ||
        b.calls - a.calls
      )
    }
    return b.calls - a.calls || b.errors - a.errors || a.tool.localeCompare(b.tool)
  })

  const docs: OverviewDocRow[] = snapshot.report.topReadDocs.map((d) => ({
    key: `doc:${d.path}`,
    path: d.path,
    kind: d.kind,
    reads: d.reads,
    estTokensTotal: d.estTokensTotal,
    sessions: d.sessions,
    sessionPct: totalSessions > 0 ? pct1(d.sessions, totalSessions) : d.sessionPct,
  }))
  docs.sort((a, b) => {
    if (sort.docs === 'tokens') {
      return (
        b.estTokensTotal - a.estTokensTotal || b.reads - a.reads || a.path.localeCompare(b.path)
      )
    }
    if (sort.docs === 'sessions') {
      return b.sessions - a.sessions || b.reads - a.reads || a.path.localeCompare(b.path)
    }
    return b.reads - a.reads || b.estTokensTotal - a.estTokensTotal || a.path.localeCompare(b.path)
  })

  const shell: OverviewShellRow[] = [...shellMap.entries()].map(([program, s]) => ({
    key: `shell:${program}`,
    program,
    calls: s.calls,
    errors: s.errors,
    failureRatePct: pct1(s.errors, s.calls),
    avgDurationMs: s.durCount > 0 ? Math.round(s.durSum / s.durCount) : null,
    maxDurationMs: s.maxDur,
    sampleCommand: s.sampleCommand,
    sessions: s.sessions.size,
  }))
  shell.sort((a, b) => {
    if (sort.shell === 'errors') {
      return b.errors - a.errors || b.calls - a.calls || a.program.localeCompare(b.program)
    }
    if (sort.shell === 'duration') {
      return (
        (b.maxDurationMs ?? -1) - (a.maxDurationMs ?? -1) ||
        (b.avgDurationMs ?? -1) - (a.avgDurationMs ?? -1) ||
        b.calls - a.calls
      )
    }
    return b.calls - a.calls || b.errors - a.errors || a.program.localeCompare(b.program)
  })

  const unread: OverviewUnreadRow[] = snapshot.report.deadAssets.map((a) => ({
    key: `unread:${a.path}`,
    path: a.path,
    kind: a.kind,
    lazyTokens: a.lazyTokens,
    eagerTokensClaude: a.eagerTokensClaude,
    eagerTokensCursor: a.eagerTokensCursor,
  }))
  unread.sort((a, b) => {
    if (sort.unread === 'path') return a.path.localeCompare(b.path)
    return b.lazyTokens - a.lazyTokens || a.path.localeCompare(b.path)
  })

  return { tools, docs, shell, unread }
}

function overviewRowOrder(
  tables: OverviewTables,
): Array<{ key: string; section: OverviewSectionId }> {
  return [
    ...tables.tools.map((r) => ({ key: r.key, section: 'tools' as const })),
    ...tables.docs.map((r) => ({ key: r.key, section: 'docs' as const })),
    ...tables.shell.map((r) => ({ key: r.key, section: 'shell' as const })),
    ...tables.unread.map((r) => ({ key: r.key, section: 'unread' as const })),
  ]
}

const DEFAULT_OVERVIEW_SORT: OverviewSortState = {
  tools: 'calls',
  docs: 'reads',
  shell: 'calls',
  unread: 'tokens',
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

function findThreadById(snapshot: TuiSnapshot, sessionId: string | null): TuiThread | null {
  if (!sessionId) return null
  return (
    snapshot.active.find((t) => t.sessionId === sessionId) ??
    snapshot.historic.find((t) => t.sessionId === sessionId) ??
    null
  )
}

export function createInitialTuiState(snapshot: TuiSnapshot): TuiState {
  const first = snapshot.active[0] ?? snapshot.historic[0] ?? null
  const tables = buildOverviewTables(snapshot, DEFAULT_OVERVIEW_SORT)
  const firstOverview = overviewRowOrder(tables)[0]?.key ?? null
  return {
    snapshot,
    tab: 'threads',
    selectedId: first?.sessionId ?? null,
    expandedIds: new Set<string>(),
    detailSessionId: null,
    timelineCursor: 0,
    timelineScroll: 0,
    timelineExpandedIndices: new Set<number>(),
    searchActive: false,
    searchQuery: '',
    overviewSelectedKey: firstOverview,
    overviewExpandedKeys: new Set<string>(),
    overviewSort: { ...DEFAULT_OVERVIEW_SORT },
    overviewScroll: 0,
    quit: false,
  }
}

export function applyTuiSnapshot(state: TuiState, snapshot: TuiSnapshot): TuiState {
  const next: TuiState = { ...state, snapshot }
  const { ordered } = visibleThreads(next)
  const keepSelection = next.selectedId && ordered.some((t) => t.sessionId === next.selectedId)
  const detailThread = findThreadById(snapshot, next.detailSessionId)
  const detailEntries = detailThread ? buildTimelineEntries(detailThread) : []
  const maxCursor = Math.max(0, detailEntries.length - 1)

  const tables = buildOverviewTables(snapshot, next.overviewSort)
  const overviewKeys = overviewRowOrder(tables)
  const keepOverview =
    next.overviewSelectedKey && overviewKeys.some((r) => r.key === next.overviewSelectedKey)

  const keptTimelineExpanded = new Set<number>()
  if (detailThread) {
    for (const idx of next.timelineExpandedIndices) {
      if (idx >= 0 && idx < detailEntries.length && detailEntries[idx]?.kind === 'event') {
        keptTimelineExpanded.add(idx)
      }
    }
  }

  return {
    ...next,
    selectedId: keepSelection ? next.selectedId : (ordered[0]?.sessionId ?? null),
    detailSessionId: detailThread ? next.detailSessionId : null,
    timelineCursor: detailThread ? Math.min(next.timelineCursor, maxCursor) : 0,
    timelineScroll: detailThread ? Math.min(next.timelineScroll, maxCursor) : 0,
    timelineExpandedIndices: keptTimelineExpanded,
    overviewSelectedKey: keepOverview ? next.overviewSelectedKey : (overviewKeys[0]?.key ?? null),
  }
}

function cycleOverviewSort(sort: OverviewSortState, section: OverviewSectionId): OverviewSortState {
  if (section === 'tools') {
    const order: OverviewToolsSort[] = ['calls', 'errors', 'duration']
    const next = order[(order.indexOf(sort.tools) + 1) % order.length] as OverviewToolsSort
    return { ...sort, tools: next }
  }
  if (section === 'docs') {
    const order: OverviewDocsSort[] = ['reads', 'tokens', 'sessions']
    const next = order[(order.indexOf(sort.docs) + 1) % order.length] as OverviewDocsSort
    return { ...sort, docs: next }
  }
  if (section === 'shell') {
    const order: OverviewShellSort[] = ['calls', 'errors', 'duration']
    const next = order[(order.indexOf(sort.shell) + 1) % order.length] as OverviewShellSort
    return { ...sort, shell: next }
  }
  const order: OverviewUnreadSort[] = ['tokens', 'path']
  const next = order[(order.indexOf(sort.unread) + 1) % order.length] as OverviewUnreadSort
  return { ...sort, unread: next }
}

/** Pure keyboard state reducer for the live TUI (aligned with `reeval run` arrow conventions). */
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
      const next: TuiState = {
        ...state,
        searchQuery: nextQuery,
        tab: 'threads',
        detailSessionId: null,
      }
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
    const nextTab: TuiTab = state.tab === 'threads' ? 'overview' : 'threads'
    if (nextTab === 'overview' && !state.overviewSelectedKey) {
      const tables = buildOverviewTables(state.snapshot, state.overviewSort)
      const first = overviewRowOrder(tables)[0]?.key ?? null
      return { ...state, tab: nextTab, overviewSelectedKey: first }
    }
    return { ...state, tab: nextTab }
  }
  if (key.input === '/') {
    return { ...state, tab: 'threads', detailSessionId: null, searchActive: true }
  }

  // Interactive Overview tab controls.
  if (state.tab === 'overview') {
    const tables = buildOverviewTables(state.snapshot, state.overviewSort)
    const rows = overviewRowOrder(tables)
    if (!rows.length) {
      if (key.downArrow || key.input === 'j') {
        return { ...state, overviewScroll: state.overviewScroll + 1 }
      }
      if (key.upArrow || key.input === 'k') {
        return { ...state, overviewScroll: Math.max(0, state.overviewScroll - 1) }
      }
      return state
    }

    const curIdx = Math.max(
      0,
      rows.findIndex((r) => r.key === state.overviewSelectedKey),
    )
    const currentRow = rows[curIdx] ?? rows[0]!
    const pageStep = Math.max(3, (key.pageSize ?? 12) - 2)

    if (key.downArrow || key.input === 'j') {
      const nextIdx = Math.min(rows.length - 1, curIdx + 1)
      return { ...state, overviewSelectedKey: rows[nextIdx]?.key ?? currentRow.key }
    }
    if (key.upArrow || key.input === 'k') {
      const nextIdx = Math.max(0, curIdx - 1)
      return { ...state, overviewSelectedKey: rows[nextIdx]?.key ?? currentRow.key }
    }
    if (key.pageDown || key.input === 'd') {
      const nextIdx = Math.min(rows.length - 1, curIdx + pageStep)
      return { ...state, overviewSelectedKey: rows[nextIdx]?.key ?? currentRow.key }
    }
    if (key.pageUp || key.input === 'u') {
      const nextIdx = Math.max(0, curIdx - pageStep)
      return { ...state, overviewSelectedKey: rows[nextIdx]?.key ?? currentRow.key }
    }
    if (key.rightArrow) {
      const nextExpanded = new Set(state.overviewExpandedKeys)
      nextExpanded.add(currentRow.key)
      return { ...state, overviewExpandedKeys: nextExpanded }
    }
    if (key.leftArrow || key.escape) {
      if (state.overviewExpandedKeys.has(currentRow.key)) {
        const nextExpanded = new Set(state.overviewExpandedKeys)
        nextExpanded.delete(currentRow.key)
        return { ...state, overviewExpandedKeys: nextExpanded }
      }
      return state
    }
    if (key.return || key.input === ' ') {
      const nextExpanded = new Set(state.overviewExpandedKeys)
      if (nextExpanded.has(currentRow.key)) nextExpanded.delete(currentRow.key)
      else nextExpanded.add(currentRow.key)
      return { ...state, overviewExpandedKeys: nextExpanded }
    }
    if (key.input === 's') {
      const nextSort = cycleOverviewSort(state.overviewSort, currentRow.section)
      return { ...state, overviewSort: nextSort }
    }
    // Jump directly to a section via `1`-`4` or `[` / `]`.
    const presentSections = [...new Set(rows.map((r) => r.section))]
    const jumpToSection = (section: OverviewSectionId | undefined): TuiState => {
      if (!section) return state
      const target = rows.find((r) => r.section === section)
      return target ? { ...state, overviewSelectedKey: target.key } : state
    }
    if (key.input === ']' || key.input === '[') {
      const secIdx = presentSections.indexOf(currentRow.section)
      const delta = key.input === ']' ? 1 : -1
      const nextSec =
        presentSections[(secIdx + delta + presentSections.length) % presentSections.length]
      return jumpToSection(nextSec)
    }
    if (key.input >= '1' && key.input <= '4') {
      return jumpToSection(presentSections[Number(key.input) - 1])
    }
    return state
  }

  // Full scrollable Thread Detail / Timeline view.
  if (state.detailSessionId !== null) {
    const thread = findThreadById(state.snapshot, state.detailSessionId)
    if (!thread) {
      return {
        ...state,
        detailSessionId: null,
        timelineCursor: 0,
        timelineScroll: 0,
        timelineExpandedIndices: new Set<number>(),
      }
    }
    const entries = buildTimelineEntries(thread)
    const maxIdx = Math.max(0, entries.length - 1)
    const curIdx = Math.max(0, Math.min(state.timelineCursor, maxIdx))
    const curEntry = entries[curIdx]

    if (key.rightArrow) {
      if (curEntry?.kind === 'event') {
        const nextExpanded = new Set(state.timelineExpandedIndices)
        nextExpanded.add(curIdx)
        return { ...state, timelineCursor: curIdx, timelineExpandedIndices: nextExpanded }
      }
      return state
    }
    if (key.return || key.input === ' ') {
      if (curEntry?.kind === 'event') {
        const nextExpanded = new Set(state.timelineExpandedIndices)
        if (nextExpanded.has(curIdx)) nextExpanded.delete(curIdx)
        else nextExpanded.add(curIdx)
        return { ...state, timelineCursor: curIdx, timelineExpandedIndices: nextExpanded }
      }
      return state
    }
    if (key.leftArrow) {
      if (state.timelineExpandedIndices.has(curIdx)) {
        const nextExpanded = new Set(state.timelineExpandedIndices)
        nextExpanded.delete(curIdx)
        return { ...state, timelineCursor: curIdx, timelineExpandedIndices: nextExpanded }
      }
      return {
        ...state,
        detailSessionId: null,
        timelineCursor: 0,
        timelineScroll: 0,
        timelineExpandedIndices: new Set<number>(),
      }
    }
    if (key.escape) {
      if (state.timelineExpandedIndices.has(curIdx)) {
        const nextExpanded = new Set(state.timelineExpandedIndices)
        nextExpanded.delete(curIdx)
        return { ...state, timelineCursor: curIdx, timelineExpandedIndices: nextExpanded }
      }
      if (state.timelineExpandedIndices.size > 0) {
        return { ...state, timelineExpandedIndices: new Set<number>() }
      }
      return {
        ...state,
        detailSessionId: null,
        timelineCursor: 0,
        timelineScroll: 0,
        timelineExpandedIndices: new Set<number>(),
      }
    }

    const cap = Math.max(4, (key.pageSize ?? 16) - 8)
    const pageStep = Math.max(3, cap - 1)

    const moveTimeline = (nextCursor: number): TuiState => {
      const clamped = Math.max(0, Math.min(maxIdx, nextCursor))
      let nextScroll = Math.max(
        0,
        Math.min(state.timelineScroll, Math.max(0, entries.length - cap)),
      )
      if (clamped < nextScroll) nextScroll = clamped
      else if (clamped >= nextScroll + cap) nextScroll = clamped - cap + 1
      return { ...state, timelineCursor: clamped, timelineScroll: nextScroll }
    }

    if (key.downArrow || key.input === 'j') {
      return moveTimeline(curIdx + 1)
    }
    if (key.upArrow || key.input === 'k') {
      return moveTimeline(curIdx - 1)
    }
    if (key.pageDown || key.input === 'd') {
      return moveTimeline(curIdx + pageStep)
    }
    if (key.pageUp || key.input === 'u') {
      return moveTimeline(curIdx - pageStep)
    }
    if (key.input === 'g') {
      return { ...state, timelineCursor: 0, timelineScroll: 0 }
    }
    if (key.input === 'G') {
      return moveTimeline(maxIdx)
    }
    return state
  }

  // Threads list mode: matches `reeval run`'s `ink-list.ts` (`→` open -> `→` full timeline, `←` step back).
  if (key.escape && state.searchQuery) {
    const cleared: TuiState = { ...state, searchQuery: '' }
    const { ordered } = visibleThreads(cleared)
    return { ...cleared, selectedId: ordered[0]?.sessionId ?? null }
  }

  const { ordered } = visibleThreads(state)
  if (!ordered.length) return state
  const currentIdx = Math.max(
    0,
    ordered.findIndex((t) => t.sessionId === state.selectedId),
  )
  const target = ordered[currentIdx]
  if (!target) return state

  if (key.downArrow || key.input === 'j') {
    const nextIdx = Math.min(ordered.length - 1, currentIdx + 1)
    return { ...state, selectedId: ordered[nextIdx]?.sessionId ?? state.selectedId }
  }
  if (key.upArrow || key.input === 'k') {
    const nextIdx = Math.max(0, currentIdx - 1)
    return { ...state, selectedId: ordered[nextIdx]?.sessionId ?? state.selectedId }
  }
  if (key.rightArrow) {
    if (state.expandedIds.has(target.sessionId)) {
      return {
        ...state,
        selectedId: target.sessionId,
        detailSessionId: target.sessionId,
        timelineCursor: 0,
        timelineScroll: 0,
        timelineExpandedIndices: new Set<number>(),
      }
    }
    const nextExpanded = new Set(state.expandedIds)
    nextExpanded.add(target.sessionId)
    return { ...state, selectedId: target.sessionId, expandedIds: nextExpanded }
  }
  if (key.leftArrow || key.escape) {
    if (state.expandedIds.has(target.sessionId)) {
      const nextExpanded = new Set(state.expandedIds)
      nextExpanded.delete(target.sessionId)
      return { ...state, selectedId: target.sessionId, expandedIds: nextExpanded }
    }
    return state
  }
  if (key.return || key.input === ' ') {
    const nextExpanded = new Set(state.expandedIds)
    if (nextExpanded.has(target.sessionId)) nextExpanded.delete(target.sessionId)
    else nextExpanded.add(target.sessionId)
    return { ...state, selectedId: target.sessionId, expandedIds: nextExpanded }
  }

  return state
}

const formatNum = (n: number) => n.toLocaleString('en-US')

export const formatShortDuration = (ms: number | null): string => {
  if (ms === null || ms < 0) return '—'
  if (ms < 1000) return `${Math.round(ms)}ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`
  return formatDuration(ms)
}

const pad2 = (n: number) => String(n).padStart(2, '0')

/** Formats an ISO timestamp as wall-clock `HH:MM`. */
export function formatClockHHMM(ts: string): string {
  const ms = Date.parse(ts)
  if (!Number.isFinite(ms)) return '--:--'
  const d = new Date(ms)
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`
}

/** Formats an ISO timestamp as wall-clock `HH:MM:SS`. */
export function formatClockHHMMSS(ts: string): string {
  const ms = Date.parse(ts)
  if (!Number.isFinite(ms)) return '--:--:--'
  const d = new Date(ms)
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`
}

/** Formats an ISO timestamp as `YYYY-MM-DD HH:MM:SS` for expanded detail blocks. */
function formatFullClock(ts: string): string {
  const ms = Date.parse(ts)
  if (!Number.isFinite(ms)) return ts
  const d = new Date(ms)
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`
}

/** Wraps plain text across lines of at most `maxWidth` characters without dropping content. */
function wrapText(text: string, maxWidth: number): string[] {
  const limit = Math.max(16, maxWidth)
  if (text.length <= limit) return [text]
  const out: string[] = []
  let rest = text
  while (rest.length > limit) {
    let split = rest.lastIndexOf(' ', limit)
    if (split < Math.floor(limit * 0.4)) split = limit
    out.push(rest.slice(0, split).trimEnd())
    rest = rest.slice(split).trimStart()
  }
  if (rest.length > 0) out.push(rest)
  return out
}

const clip = (text: string, max: number): string =>
  max <= 1 ? '' : text.length > max ? `${text.slice(0, max - 1)}…` : text

const padVisual = (text: string, width: number): string => {
  const vis = stripAnsi(text).length
  return vis >= width ? text : `${text}${' '.repeat(width - vis)}`
}

const padVisualStart = (text: string, width: number): string => {
  const vis = stripAnsi(text).length
  return vis >= width ? text : `${' '.repeat(width - vis)}${text}`
}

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
  bodyHeight = 16,
): { header: string[]; body: RenderedLine[]; footer: string[] } {
  const width = Math.max(48, columns)
  const r = state.snapshot.report
  const { active, historic } = visibleThreads(state)
  const totalVisible = active.length + historic.length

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

  // Line 1: Clean identity & repo path (matching `reeval run`'s ◆ mark).
  const repoDisplay = clip(state.snapshot.repoRoot, Math.max(20, width - 38))
  const titleLine = `  ${c.teal('◆')}  ${c.bold(c.brand('reeval sessions'))}${c.dim(scope)}${liveBadge}   ${c.muted(repoDisplay)}`

  // Line 2: Tab bar (plus breadcrumb when focused inside full thread detail).
  const detailThread =
    state.tab === 'threads' ? findThreadById(state.snapshot, state.detailSessionId) : null
  const threadsTab =
    state.tab === 'threads'
      ? `${c.brand('▸')} ${c.bold(c.brand('Threads'))} ${c.dim(`(${totalVisible})`)}`
      : c.muted(`  Threads (${totalVisible})`)
  const overviewTab =
    state.tab === 'overview'
      ? `${c.brand('▸')} ${c.bold(c.brand('Overview'))}`
      : c.muted('  Overview')
  const breadcrumb = detailThread
    ? `   ${c.dim('›')} ${c.bold(clip(detailThread.title, Math.max(18, width - 40)))}`
    : ''
  const tabLine = `  ${threadsTab}    ${overviewTab}${breadcrumb}`

  // Line 3: De-squashed crisp summary metrics with clear label vs value contrast.
  // Unread count is strictly neutral/informational (progressive disclosure means 0 reads is normal).
  const eagerParts = [
    r.contextTokens.medianEagerClaude !== null
      ? `cc ~${formatNum(r.contextTokens.medianEagerClaude)}`
      : null,
    r.contextTokens.medianEagerCursor !== null
      ? `cursor ~${formatNum(r.contextTokens.medianEagerCursor)}`
      : null,
  ].filter(Boolean)
  const errDisplay =
    r.totalToolErrors > 0 ? c.red(` (${r.totalToolErrors} err)`) : c.dim(' (0 err)')
  const summaryParts = [
    `${c.dim('Sessions')} ${c.bold(String(r.totalSessions))}`,
    `${c.dim('Tools')} ${c.bold(formatNum(r.totalToolCalls))}${errDisplay}`,
    eagerParts.length > 0 ? `${c.dim('Eager')} ${c.teal(`${eagerParts.join(' / ')} tok`)}` : null,
    `${c.dim('Lazy read')} ${c.teal(`~${formatNum(r.contextTokens.medianLazyRead)} tok`)} ${c.dim(`/ ~${formatNum(r.contextTokens.latestLazyAvailable)} avail`)}`,
    r.deadAssets.length > 0 ? `${c.dim('Unread')} ${c.muted(String(r.deadAssets.length))}` : null,
  ].filter(Boolean)
  const summaryLine = `  ${summaryParts.join(c.dim('  ·  '))}`

  // Line 4: Search bar (when active/filtering) or clean subtle rule.
  const dividerLine =
    state.searchActive || state.searchQuery
      ? `  ${c.bold(c.teal('/'))} ${state.searchQuery}${state.searchActive ? c.brand('▏') : ''}${c.dim(`  (${totalVisible}/${state.snapshot.active.length + state.snapshot.historic.length} matching)`)}`
      : c.dim('─'.repeat(Math.min(width, 120)))

  const header: string[] = [titleLine, tabLine, summaryLine, dividerLine]

  let body: RenderedLine[]
  let footerHint: string

  if (state.tab === 'overview') {
    body = renderOverviewLines(state, width, c)
    footerHint =
      '↑↓ move  ·  → open  ·  ← close  ·  s sort  ·  1-4 section  ·  Tab threads  ·  r refresh  ·  q quit'
  } else if (detailThread) {
    body = renderThreadDetailView(detailThread, state, width, bodyHeight, c)
    const entries = buildTimelineEntries(detailThread)
    const curIdx = Math.max(0, Math.min(state.timelineCursor, Math.max(0, entries.length - 1)))
    const curEntry = entries[curIdx]
    const isExpanded = state.timelineExpandedIndices.has(curIdx)
    const stepHints = isExpanded
      ? '← close'
      : curEntry?.kind === 'event'
        ? '→ details  ·  ← back'
        : '← back'
    footerHint = `↑↓ select  ·  ${stepHints}  ·  PgUp/PgDn scroll  ·  g/G top/end  ·  Tab overview  ·  r refresh  ·  q quit`
  } else {
    body = renderThreadsLines(state, active, historic, width, c, pulseFrame)
    const selectedExpanded = !!state.selectedId && state.expandedIds.has(state.selectedId)
    const stepHint = selectedExpanded ? '→ timeline' : '→ open'
    footerHint = state.searchActive
      ? 'Type to filter  ·  Enter confirm  ·  Esc clear  ·  Ctrl+C quit'
      : `↑↓ move  ·  ${stepHint}  ·  ← close  ·  / search  ·  Tab overview  ·  r refresh  ·  q quit`
  }

  const footer = [c.dim('─'.repeat(Math.min(width, 120))), `  ${c.dim(footerHint)}`]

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
        ? `  ${c.muted(`No threads match "${state.searchQuery}". Press Esc to clear.`)}`
        : `  ${c.muted('No sessions recorded yet. Start a Claude Code or Cursor session to stream live.')}`,
    })
    return lines
  }

  const renderSection = (label: string, items: readonly TuiThread[], liveSection: boolean) => {
    if (!items.length) return
    const dot = liveSection ? (pulseFrame % 2 === 0 ? c.green('● ') : c.teal('◉ ')) : ''
    lines.push({ text: `  ${dot}${c.bold(liveSection ? c.green(label) : c.muted(label))}` })
    for (const t of items) {
      const selected = t.sessionId === state.selectedId
      const expanded = state.expandedIds.has(t.sessionId)
      const pointer = selected ? c.blue('❯') : ' '
      const caret = expanded ? '▾' : '▸'
      const harnessBadge = t.harness === 'claude-code' ? c.orange('[claude]') : c.blue('[cursor]')
      const liveTag = t.isLive ? ` ${c.green('LIVE')}` : ''
      const errTag = t.toolErrors > 0 ? c.red(` ${t.toolErrors} err`) : ''
      const slowTag = t.slowCalls.length > 0 ? c.yellow(` ${t.slowCalls.length} slow`) : ''
      const modTag = t.bundleModified ? c.yellow(' bundle*') : ''
      const meta = [
        plural(t.turns, 'turn'),
        plural(t.toolCalls, 'tool'),
        formatShortDuration(t.durationMs),
        t.lazyTokensRead > 0 ? `~${formatNum(t.lazyTokensRead)} tok read` : null,
      ]
        .filter(Boolean)
        .join(' · ')
      const titleBudget = Math.max(18, width - 64)
      const titleText = clip(t.title, titleBudget)
      const rowText = `  ${pointer} ${c.dim(caret)} ${harnessBadge}${liveTag} ${selected ? c.bold(titleText) : titleText}  ${c.dim(meta)}${errTag}${slowTag}${modTag}`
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

function renderThreadMetaLines(
  t: TuiThread,
  pad: string,
  width: number,
  c: Colors,
  options?: { unreadCap?: number; showLists?: boolean },
): RenderedLine[] {
  const unreadCap = options?.unreadCap ?? INLINE_UNREAD_CAP
  const showLists = options?.showLists ?? true
  const out: RenderedLine[] = []
  const idShort = t.sessionId.slice(0, 12)
  const branchInfo = t.gitBranch
    ? `${t.gitBranch}${t.gitSha ? `@${t.gitSha.slice(0, 7)}` : ''}`
    : (t.gitSha?.slice(0, 7) ?? '—')
  const metaParts = [
    `${c.dim('ID')} ${c.muted(idShort)}`,
    `${c.dim('Model')} ${t.model ?? c.dim('(unknown)')}`,
    `${c.dim('Branch')} ${c.muted(branchInfo)}`,
    t.costUsd !== null ? `${c.dim('Cost')} ${c.green(`$${t.costUsd.toFixed(4)}`)}` : null,
  ].filter(Boolean)
  out.push({ text: `${pad}${metaParts.join(c.dim('  ·  '))}`, itemId: t.sessionId })

  const tokenParts = [
    `${c.dim('Eager')} ${c.teal(`~${formatNum(t.eagerTokens)} tok`)}`,
    `${c.dim('Lazy read')} ${c.teal(`~${formatNum(t.lazyTokensRead)} tok`)} ${c.dim(`of ~${formatNum(t.lazyTokensAvailable)} tok avail`)}`,
    t.bundleHashStart
      ? `${c.dim('Bundle')} ${c.muted(t.bundleHashStart.slice(0, 8))}${t.bundleModified ? c.yellow(' (modified)') : ''}`
      : null,
  ].filter(Boolean)
  out.push({ text: `${pad}${tokenParts.join(c.dim('  ·  '))}`, itemId: t.sessionId })

  if (showLists && (t.contextItems.length > 0 || t.skillItems.length > 0)) {
    const loadedContext = t.contextItems.filter((item) => item.status !== 'unread')
    const unreadContext = t.contextItems.filter((item) => item.status === 'unread')
    const shownContextLoaded = loadedContext.slice(0, 8)
    const shownContextUnread = unreadContext.slice(0, unreadCap)

    const loadedSkills = t.skillItems.filter((item) => item.status !== 'unread')
    const unreadSkills = t.skillItems.filter((item) => item.status === 'unread')
    const shownSkillsLoaded = loadedSkills.slice(0, 8)
    const shownSkillsUnread = unreadSkills.slice(0, unreadCap)

    const allLabels = [
      ...shownContextLoaded.map((i) => i.path),
      ...shownContextUnread.map((i) => i.path),
      ...shownSkillsLoaded.map((i) => i.name),
      ...shownSkillsUnread.map((i) => i.name),
    ]
    const maxLabel = allLabels.reduce((m, s) => Math.max(m, s.length), 16)
    const maxBudget = Math.max(18, width - pad.length - 30)
    const nameColW = Math.min(Math.max(18, maxLabel), maxBudget)

    if (t.contextItems.length > 0) {
      out.push({ text: '', itemId: t.sessionId })
      out.push({ text: `${pad}${c.bold('Context:')}`, itemId: t.sessionId })
      for (const item of shownContextLoaded) {
        const label = clip(item.path, nameColW).padEnd(nameColW)
        const status =
          item.status === 'eager'
            ? `${c.teal(`eager (~${formatNum(item.estTokens)} tok)`)}${item.reads > 0 ? c.dim(`, ${plural(item.reads, 'read')}`) : ''}`
            : `${c.muted(plural(item.reads, 'read'))}${item.estTokens > 0 ? c.dim(`, ~${formatNum(item.estTokens)} tok`) : ''}`
        out.push({
          text: `${pad}  ${c.green('✓')} ${label}  ${status}`,
          itemId: t.sessionId,
        })
      }
      if (loadedContext.length > shownContextLoaded.length) {
        out.push({
          text: `${pad}  ${c.dim(`… ${loadedContext.length - shownContextLoaded.length} more loaded`)}`,
          itemId: t.sessionId,
        })
      }
      for (const item of shownContextUnread) {
        const label = clip(item.path, nameColW).padEnd(nameColW)
        out.push({
          text: `${pad}  ${c.dim('·')} ${c.dim(label)}  ${c.dim('not loaded')}`,
          itemId: t.sessionId,
        })
      }
      if (unreadContext.length > shownContextUnread.length) {
        out.push({
          text: `${pad}  ${c.dim(`… ${unreadContext.length - shownContextUnread.length} more not loaded`)}`,
          itemId: t.sessionId,
        })
      }
    }

    if (t.skillItems.length > 0) {
      out.push({ text: '', itemId: t.sessionId })
      out.push({ text: `${pad}${c.bold('Skills:')}`, itemId: t.sessionId })
      for (const item of shownSkillsLoaded) {
        const label = clip(item.name, nameColW).padEnd(nameColW)
        const status = `${c.muted(plural(item.reads, 'read'))}${item.estTokens > 0 ? c.dim(`, ~${formatNum(item.estTokens)} tok`) : ''}`
        out.push({
          text: `${pad}  ${c.green('✓')} ${c.teal(label)}  ${status}`,
          itemId: t.sessionId,
        })
      }
      if (loadedSkills.length > shownSkillsLoaded.length) {
        out.push({
          text: `${pad}  ${c.dim(`… ${loadedSkills.length - shownSkillsLoaded.length} more loaded`)}`,
          itemId: t.sessionId,
        })
      }
      for (const item of shownSkillsUnread) {
        const label = clip(item.name, nameColW).padEnd(nameColW)
        out.push({
          text: `${pad}  ${c.dim('·')} ${c.dim(label)}  ${c.dim('not loaded')}`,
          itemId: t.sessionId,
        })
      }
      if (unreadSkills.length > shownSkillsUnread.length) {
        out.push({
          text: `${pad}  ${c.dim(`… ${unreadSkills.length - shownSkillsUnread.length} more not loaded`)}`,
          itemId: t.sessionId,
        })
      }
    }
  }

  if (t.shellFailures.length > 0 || t.slowCalls.length > 0) {
    if (showLists && (t.contextItems.length > 0 || t.skillItems.length > 0)) {
      out.push({ text: '', itemId: t.sessionId })
    }
  }

  if (t.shellFailures.length > 0) {
    const fails = t.shellFailures
      .slice(0, 4)
      .map((f) => `${c.red(f.program)}${f.exitCode !== null ? c.dim(` (exit ${f.exitCode})`) : ''}`)
      .join(', ')
    out.push({ text: `${pad}${c.bold(c.red('Shell failures:'))} ${fails}`, itemId: t.sessionId })
  }

  if (t.slowCalls.length > 0) {
    const slows = t.slowCalls
      .slice(0, 4)
      .map((s) => `${c.yellow(formatShortDuration(s.durationMs))} ${s.tool} ${c.dim(s.label)}`)
      .join(', ')
    out.push({ text: `${pad}${c.bold(c.yellow('Slow calls:'))} ${slows}`, itemId: t.sessionId })
  }

  return out
}

function formatTimelineEventDetail(e: NormalizedEvent, maxDetailWidth: number, c: Colors): string {
  if (e.type === 'shell_exec') {
    const raw = e.command ?? e.program ?? ''
    return raw ? c.dim(clip(raw, maxDetailWidth)) : ''
  }
  if ((e.type === 'file_read' || e.type === 'file_edit') && e.path) {
    const range =
      e.lineOffset !== undefined && e.lineLimit !== undefined
        ? `:${e.lineOffset}-${e.lineOffset + e.lineLimit - 1}`
        : ''
    const tokSuffix = e.estTokens && e.estTokens > 0 ? ` (~${formatNum(e.estTokens)} tok)` : ''
    const pathPart = clip(`${e.path}${range}`, Math.max(12, maxDetailWidth - tokSuffix.length))
    return `${c.muted(pathPart)}${tokSuffix ? c.dim(tokSuffix) : ''}`
  }
  if (e.type === 'skill_load') {
    const label = e.skillName ?? e.path ?? ''
    return label ? c.dim(clip(label, maxDetailWidth)) : ''
  }
  if (e.detail) {
    return c.dim(clip(e.detail, maxDetailWidth))
  }
  return ''
}

function renderTimelineEntryLine(
  entry: TimelineEntry,
  pad: string,
  width: number,
  c: Colors,
  selected = false,
  options?: { selectable?: boolean; expanded?: boolean },
): string {
  const selectable = options?.selectable === true
  const expanded = options?.expanded === true

  if (entry.kind === 'turn_divider') {
    const idlePart =
      entry.idleMs !== null && entry.idleMs >= IDLE_DIVIDER_MIN_MS
        ? ` (after ${formatShortDuration(entry.idleMs)} idle)`
        : ''
    const label = ` Turn ${entry.turn} · ${formatClockHHMMSS(entry.ts)}${idlePart} `
    const prefixCols = selectable ? 4 : 2
    const avail = Math.max(20, width - pad.length - prefixCols)
    const sideLen = Math.max(3, Math.floor((avail - label.length) / 2))
    const rightLen = Math.max(3, avail - label.length - sideLen)
    const prefix = selectable
      ? selected
        ? `${c.blue('❯')}   `
        : '    '
      : selected
        ? `${c.blue('❯')} `
        : '  '
    return `${pad}${prefix}${c.dim('─'.repeat(sideLen))}${c.muted(label)}${c.dim('─'.repeat(rightLen))}`
  }

  const e = entry.event
  const failed = isEventFailed(e)
  const clock = c.dim(formatClockHHMMSS(e.ts))
  const status = failed ? c.red('✗') : c.green('✓')
  const toolRaw = displayToolName(e)
  const toolWidth = 11
  const toolText = clip(toolRaw, toolWidth).padEnd(toolWidth)
  const toolStyled = failed
    ? c.red(toolText)
    : selected
      ? c.bold(c.teal(toolText))
      : c.teal(toolText)

  const durRaw = e.durationMs !== undefined ? formatShortDuration(e.durationMs) : '—'
  const durWidth = 7
  const durPadded = durRaw.padStart(durWidth)
  const durStyled =
    e.durationMs !== undefined && e.durationMs >= SLOW_TOOL_MS
      ? c.yellow(durPadded)
      : c.dim(durPadded)

  const prefixCols = selectable ? 4 : 2
  const fixedChars = pad.length + prefixCols + 8 + 2 + 1 + 2 + toolWidth + 2 + 2 + durWidth
  const detailBudget = Math.max(14, width - fixedChars)
  const detailStyled = formatTimelineEventDetail(e, detailBudget, c)
  const detailCol = padVisual(detailStyled, detailBudget)
  const pointer = selected ? c.blue('❯') : ' '
  const prefix = selectable ? `${pointer} ${c.dim(expanded ? '▾' : '▸')} ` : `${pointer} `

  return `${pad}${prefix}${clock}  ${status}  ${toolStyled}  ${detailCol}  ${durStyled}`
}

function renderTimelineEventDetailBlock(
  e: NormalizedEvent,
  pad: string,
  width: number,
  c: Colors,
): string[] {
  const gutter = `${pad}      ${c.dim('│')} `
  const gutterCols = pad.length + 8
  const contentWidth = Math.max(24, width - gutterCols)
  const lines: string[] = []

  const pushLabeled = (label: string, value: string, style: (s: string) => string = (s) => s) => {
    const labelStr = `${label}: `
    const wrapped = wrapText(value, Math.max(16, contentWidth - labelStr.length))
    for (let idx = 0; idx < wrapped.length; idx++) {
      const prefix = idx === 0 ? c.dim(labelStr) : ' '.repeat(labelStr.length)
      lines.push(`${gutter}${prefix}${style(wrapped[idx]!)}`)
    }
  }

  if (e.type === 'shell_exec' && e.command) {
    pushLabeled('Command', e.command)
  }
  if (e.detail) {
    pushLabeled('Args', e.detail)
  }
  if (e.path) {
    let rangeStr = ''
    if (e.lineOffset !== undefined && e.lineLimit !== undefined) {
      const endLine = e.lineOffset + e.lineLimit - 1
      rangeStr = ` (lines ${e.lineOffset}–${endLine})`
    } else if (e.lineOffset !== undefined) {
      rangeStr = ` (from line ${e.lineOffset})`
    } else if (e.lineLimit !== undefined) {
      rangeStr = ` (${plural(e.lineLimit, 'line')})`
    }
    pushLabeled('Path', `${e.path}${rangeStr}`, c.muted)
  }
  if (e.skillName) {
    pushLabeled('Skill', e.skillName, c.teal)
  }

  const failed = isEventFailed(e)
  const metaParts: string[] = []
  const statusText = failed ? c.red('failed') : c.green('ok')
  const exitText =
    e.exitCode !== undefined && e.exitCode !== null
      ? ` ${e.exitCode === 0 ? c.dim('(exit 0)') : c.red(`(exit ${e.exitCode})`)}`
      : ''
  metaParts.push(`${c.dim('Status')} ${statusText}${exitText}`)
  metaParts.push(
    `${c.dim('Duration')} ${e.durationMs !== undefined && e.durationMs >= SLOW_TOOL_MS ? c.yellow(formatShortDuration(e.durationMs)) : c.muted(formatShortDuration(e.durationMs ?? null))}`,
  )
  if (e.estTokens !== undefined && e.estTokens > 0) {
    metaParts.push(`${c.dim('Est tok')} ${c.teal(`~${formatNum(e.estTokens)} tok`)}`)
  }
  if (e.turn !== undefined) {
    metaParts.push(`${c.dim('Turn')} ${c.muted(String(e.turn))}`)
  }
  metaParts.push(`${c.dim('Time')} ${c.muted(formatFullClock(e.ts))}`)
  if (e.loadReason) {
    metaParts.push(`${c.dim('Reason')} ${c.muted(e.loadReason)}`)
  }
  if (e.isLazyDoc) {
    metaParts.push(c.teal('lazy doc'))
  }

  // Split meta strip cleanly into lines that fit `contentWidth`.
  const sep = c.dim('  ·  ')
  let curLine = ''
  for (const part of metaParts) {
    const candidate = curLine ? `${curLine}${sep}${part}` : part
    if (curLine && stripAnsi(candidate).length > contentWidth) {
      lines.push(`${gutter}${curLine}`)
      curLine = part
    } else {
      curLine = candidate
    }
  }
  if (curLine) lines.push(`${gutter}${curLine}`)

  return lines
}

function renderExpandedThread(t: TuiThread, width: number, c: Colors): RenderedLine[] {
  const pad = '        '
  const out = renderThreadMetaLines(t, pad, width, c, {
    unreadCap: INLINE_UNREAD_CAP,
    showLists: true,
  })
  const entries = buildTimelineEntries(t)
  const eventCount = entries.filter((e) => e.kind === 'event').length

  if (entries.length > 0) {
    const startClock = formatClockHHMM(t.startedAt)
    const durPart = t.durationMs !== null ? ` · ${formatShortDuration(t.durationMs)} total` : ''
    out.push({ text: '', itemId: t.sessionId })
    out.push({
      text: `${pad}${c.bold('Timeline')} ${c.dim(`(${plural(eventCount, 'event')}${durPart} · started ${startClock})`)}`,
      itemId: t.sessionId,
    })
    const toolWidth = 11
    const durWidth = 7
    const fixedChars = pad.length + 2 + 8 + 2 + 1 + 2 + toolWidth + 2 + 2 + durWidth
    const detailBudget = Math.max(14, width - fixedChars)
    out.push({
      text: `${pad}  ${c.dim(`${'Time'.padEnd(8)}  ${' '}  ${'Tool'.padEnd(toolWidth)}  ${'Details'.padEnd(detailBudget)}  ${'Dur'.padStart(durWidth)}`)}`,
      itemId: t.sessionId,
    })
    const shown = entries.slice(-INLINE_TIMELINE_PREVIEW)
    for (const entry of shown) {
      out.push({ text: renderTimelineEntryLine(entry, pad, width, c, false), itemId: t.sessionId })
    }
    if (entries.length > shown.length) {
      out.push({
        text: `${pad}  ${c.teal(`→ open full scrollable timeline (${plural(eventCount, 'event')})`)}`,
        itemId: t.sessionId,
      })
    } else {
      out.push({
        text: `${pad}  ${c.dim('→ open full timeline view')}`,
        itemId: t.sessionId,
      })
    }
  }
  return out
}

function renderThreadDetailView(
  t: TuiThread,
  state: TuiState,
  width: number,
  bodyHeight: number,
  c: Colors,
): RenderedLine[] {
  const pad = '  '
  const harnessBadge = t.harness === 'claude-code' ? c.orange('[claude]') : c.blue('[cursor]')
  const liveTag = t.isLive ? ` ${c.green('LIVE')}` : ''
  const out: RenderedLine[] = [
    {
      text: `${pad}${harnessBadge}${liveTag} ${c.bold(clip(t.title, Math.max(20, width - 26)))}  ${c.dim(`${plural(t.turns, 'turn')} · ${plural(t.toolCalls, 'tool')} · ${formatShortDuration(t.durationMs)}`)}`,
    },
    ...renderThreadMetaLines(t, `${pad}  `, width, c, {
      unreadCap: bodyHeight >= 28 ? DETAIL_UNREAD_CAP : 0,
      showLists: bodyHeight >= 24,
    }),
    { text: '' },
  ]

  const entries = buildTimelineEntries(t)
  const eventCount = entries.filter((e) => e.kind === 'event').length
  const startClock = formatClockHHMM(t.startedAt)
  const durPart = t.durationMs !== null ? ` · ${formatShortDuration(t.durationMs)} total` : ''

  if (entries.length === 0) {
    out.push({
      text: `${pad}${c.bold('Timeline')} ${c.dim(`(0 events${durPart} · started ${startClock})`)}`,
    })
    out.push({ text: `${pad}  ${c.muted('No tool events recorded in this session.')}` })
    return out
  }

  // Reserve space for the summary lines above + timeline header + column header.
  const timelineCap = Math.max(4, bodyHeight - out.length - 2)
  const cursor = Math.max(0, Math.min(state.timelineCursor, entries.length - 1))

  const renderEntryRows = (idx: number): string[] => {
    const entry = entries[idx]!
    const isExpanded = entry.kind === 'event' && state.timelineExpandedIndices.has(idx)
    const main = renderTimelineEntryLine(entry, pad, width, c, idx === cursor, {
      selectable: true,
      expanded: isExpanded,
    })
    if (!isExpanded || entry.kind !== 'event') return [main]
    return [main, ...renderTimelineEventDetailBlock(entry.event, pad, width, c)]
  }

  // Keep `cursor` (and its expanded detail block) inside the line budget without overflowing `bodyHeight`.
  const cache = new Map<number, string[]>()
  const rowsFor = (idx: number): string[] => {
    const hit = cache.get(idx)
    if (hit) return hit
    const built = renderEntryRows(idx)
    cache.set(idx, built)
    return built
  }

  let start = Math.max(0, Math.min(state.timelineScroll, cursor))
  // Advance `start` until `start..cursor` fits within `timelineCap`.
  while (start < cursor) {
    let linesNeeded = 0
    for (let i = start; i <= cursor; i++) linesNeeded += rowsFor(i).length
    if (linesNeeded <= timelineCap) break
    start++
  }

  const visibleLines: string[] = []
  let end = start
  while (end < entries.length) {
    const entryLines = rowsFor(end)
    if (visibleLines.length > 0 && visibleLines.length + entryLines.length > timelineCap) {
      break
    }
    visibleLines.push(...entryLines)
    end++
  }

  const rangeLabel = `${start + 1}–${end} of ${entries.length}`
  out.push({
    text: `${pad}${c.bold('Timeline')} ${c.brand(`(${rangeLabel}`)}${c.dim(` · ${plural(eventCount, 'event')}${durPart} · started ${startClock})`)}`,
  })

  // Column header matching renderTimelineEntryLine (with `selectable: true` 4-char prefix).
  const toolWidth = 11
  const durWidth = 7
  const fixedChars = pad.length + 4 + 8 + 2 + 1 + 2 + toolWidth + 2 + 2 + durWidth
  const detailBudget = Math.max(14, width - fixedChars)
  out.push({
    text: `${pad}    ${c.dim(`${'Time'.padEnd(8)}  ${' '}  ${'Tool'.padEnd(toolWidth)}  ${'Details'.padEnd(detailBudget)}  ${'Dur'.padStart(durWidth)}`)}`,
  })

  for (const line of visibleLines) {
    out.push({ text: line })
  }

  return out
}

function renderOverviewLines(state: TuiState, width: number, c: Colors): RenderedLine[] {
  const r = state.snapshot.report
  const lines: RenderedLine[] = []
  const push = (text: string, itemId?: string) => lines.push(itemId ? { text, itemId } : { text })

  if (r.totalSessions === 0 && state.snapshot.active.length === 0) {
    push(`  ${c.muted('No sessions recorded yet. Run `reeval sessions init` to install hooks.')}`)
    return lines
  }

  const tables = buildOverviewTables(state.snapshot, state.overviewSort)
  const selectedKey = state.overviewSelectedKey
  const expandedKeys = state.overviewExpandedKeys

  // Top summary strip with clear visual hierarchy.
  const cc = r.harnessSplit['claude-code']
  const cur = r.harnessSplit.cursor
  const harnessLine = [
    cc.count > 0
      ? `${c.orange('claude-code')} ${c.bold(String(cc.count))} ${c.dim(`(${cc.pct}%)`)}`
      : null,
    cur.count > 0
      ? `${c.blue('cursor')} ${c.bold(String(cur.count))} ${c.dim(`(${cur.pct}%)`)}`
      : null,
  ]
    .filter(Boolean)
    .join(c.dim('  ·  '))
  const errPctColor = r.totalToolErrors > 0 ? c.red : c.green
  const costPart =
    r.totalCostUsd !== null
      ? `  ${c.dim('·')}  ${c.dim('Cost')} ${c.green(`$${r.totalCostUsd.toFixed(3)}`)}`
      : ''
  push(
    `  ${c.bold(c.brand('Summary'))}   ${c.dim('Sessions')} ${c.bold(String(r.totalSessions))}${harnessLine ? `  ${c.dim('[')}${harnessLine}${c.dim(']')}` : ''}  ${c.dim('·')}  ${c.dim('Median')} ${c.bold(plural(r.medianTurns, 'turn'))}${r.medianDurationMs !== null ? `, ${c.bold(formatDuration(r.medianDurationMs))}` : ''}`,
  )
  push(
    `            ${c.dim('Tools')} ${c.bold(formatNum(r.totalToolCalls))}  ${errPctColor(`(${plural(r.totalToolErrors, 'error')}, ${r.toolErrorRatePct}%)`)}${costPart}  ${c.dim('·')}  ${c.dim('Bundles')} ${c.muted(`${r.contextTokens.distinctBundleHashes} distinct`)}${r.contextTokens.midSessionBundleEdits > 0 ? c.yellow(`, ${r.contextTokens.midSessionBundleEdits} edited`) : ''}`,
  )
  if (r.models.length > 0) {
    const modelStr = r.models.map((m) => `${m.model} ${c.dim(`(${m.sessions})`)}`).join(', ')
    push(`            ${c.dim('Models')} ${modelStr}`)
  }

  const sortMark = (active: boolean, label: string) =>
    active ? c.brand(`${label} ▼`) : c.dim(label)

  let sectionNum = 0

  // 1. Tool breakdown table.
  if (tables.tools.length > 0) {
    sectionNum++
    push('')
    push(
      `  ${c.dim(`[${sectionNum}]`)} ${c.bold(c.brand('Tool breakdown'))}  ${c.dim(`(${tables.tools.length} tools · sorted by ${state.overviewSort.tools})`)}`,
    )
    const nameW = Math.min(26, Math.max(12, width - 52))
    push(
      `      ${c.dim('Tool'.padEnd(nameW))}  ${padVisualStart(sortMark(state.overviewSort.tools === 'calls', 'Calls'), 8)}  ${padVisualStart(sortMark(state.overviewSort.tools === 'errors', 'Errors'), 9)}  ${c.dim('Avg dur'.padStart(8))}  ${padVisualStart(sortMark(state.overviewSort.tools === 'duration', 'Max dur'), 9)}`,
    )
    for (const row of tables.tools) {
      const sel = row.key === selectedKey
      const exp = expandedKeys.has(row.key)
      const ptr = sel ? c.blue('❯') : ' '
      const caret = exp ? '▾' : '▸'
      const toolLabel = clip(row.tool, nameW).padEnd(nameW)
      const callsStr = formatNum(row.calls).padStart(8)
      const errRaw = row.errors > 0 ? String(row.errors) : '0'
      const errStr = (row.errors > 0 ? c.red : c.dim)(errRaw.padStart(9))
      const avgStr = c.dim(formatShortDuration(row.avgDurationMs).padStart(8))
      const maxRaw = formatShortDuration(row.maxDurationMs).padStart(9)
      const maxStr =
        row.maxDurationMs !== null && row.maxDurationMs >= SLOW_TOOL_MS
          ? c.yellow(maxRaw)
          : c.dim(maxRaw)
      push(
        `  ${ptr} ${c.dim(caret)} ${sel ? c.bold(c.teal(toolLabel)) : c.teal(toolLabel)}  ${c.bold(callsStr)}  ${errStr}  ${avgStr}  ${maxStr}`,
        row.key,
      )
      if (exp) {
        const extra = [
          `${c.dim('Error rate')} ${row.errors > 0 ? c.red(`${row.errorRatePct}%`) : c.green('0%')}`,
          `${c.dim('Sessions')} ${c.muted(String(row.sessions))}`,
          row.slowestSample
            ? `${c.dim('Slowest')} ${c.yellow(formatShortDuration(row.slowestSample.durationMs))} ${c.muted(clip(row.slowestSample.label, 36))} ${c.dim(`[${row.slowestSample.sessionId.slice(0, 8)}]`)}`
            : null,
        ].filter(Boolean)
        push(`        ${extra.join(c.dim('  ·  '))}`, row.key)
      }
    }
  }

  // 2. Files & docs read table.
  if (tables.docs.length > 0) {
    sectionNum++
    push('')
    push(
      `  ${c.dim(`[${sectionNum}]`)} ${c.bold(c.brand('Files & docs read'))}  ${c.dim(`(${tables.docs.length} paths · sorted by ${state.overviewSort.docs})`)}`,
    )
    const pathW = Math.min(44, Math.max(20, width - 48))
    push(
      `      ${c.dim('Path'.padEnd(pathW))}  ${c.dim('Kind'.padEnd(8))}  ${padVisualStart(sortMark(state.overviewSort.docs === 'reads', 'Reads'), 7)}  ${padVisualStart(sortMark(state.overviewSort.docs === 'sessions', 'Sessions'), 10)}  ${padVisualStart(sortMark(state.overviewSort.docs === 'tokens', 'Est tok'), 10)}`,
    )
    for (const row of tables.docs) {
      const sel = row.key === selectedKey
      const exp = expandedKeys.has(row.key)
      const ptr = sel ? c.blue('❯') : ' '
      const caret = exp ? '▾' : '▸'
      const pLabel = clip(row.path, pathW).padEnd(pathW)
      const kindStr = (row.kind === 'skill' ? c.teal : c.dim)(row.kind.padEnd(8))
      const readsStr = String(row.reads).padStart(7)
      const sessStr = `${row.sessions}/${r.totalSessions}`.padStart(10)
      const tokStr =
        row.estTokensTotal > 0 ? `~${formatNum(row.estTokensTotal)}`.padStart(10) : '—'.padStart(10)
      push(
        `  ${ptr} ${c.dim(caret)} ${sel ? c.bold(pLabel) : pLabel}  ${kindStr}  ${c.bold(readsStr)}  ${c.dim(sessStr)}  ${c.teal(tokStr)}`,
        row.key,
      )
      if (exp) {
        const avgTok = row.reads > 0 ? Math.round(row.estTokensTotal / row.reads) : 0
        push(
          `        ${c.dim('Coverage')} ${c.muted(`${row.sessionPct}% of sessions`)}  ${c.dim('·')}  ${c.dim('Avg per read')} ${c.teal(`~${formatNum(avgTok)} tok`)}  ${c.dim('·')}  ${c.dim('Total')} ${c.teal(`~${formatNum(row.estTokensTotal)} tok`)}`,
          row.key,
        )
      }
    }
  }

  // 3. Shell / command breakdown table.
  if (tables.shell.length > 0) {
    sectionNum++
    push('')
    push(
      `  ${c.dim(`[${sectionNum}]`)} ${c.bold(c.brand('Shell commands'))}  ${c.dim(`(${tables.shell.length} programs · sorted by ${state.overviewSort.shell})`)}`,
    )
    const progW = Math.min(28, Math.max(14, width - 54))
    push(
      `      ${c.dim('Program'.padEnd(progW))}  ${padVisualStart(sortMark(state.overviewSort.shell === 'calls', 'Calls'), 7)}  ${padVisualStart(sortMark(state.overviewSort.shell === 'errors', 'Errors'), 8)}  ${c.dim('Fail %'.padStart(7))}  ${padVisualStart(sortMark(state.overviewSort.shell === 'duration', 'Max dur'), 9)}`,
    )
    for (const row of tables.shell) {
      const sel = row.key === selectedKey
      const exp = expandedKeys.has(row.key)
      const ptr = sel ? c.blue('❯') : ' '
      const caret = exp ? '▾' : '▸'
      const pLabel = clip(row.program, progW).padEnd(progW)
      const callsStr = String(row.calls).padStart(7)
      const errStr = (row.errors > 0 ? c.red : c.dim)(String(row.errors).padStart(8))
      const failPctStr = (row.errors > 0 ? c.red : c.dim)(`${row.failureRatePct}%`.padStart(7))
      const maxRaw = formatShortDuration(row.maxDurationMs).padStart(9)
      const maxStr =
        row.maxDurationMs !== null && row.maxDurationMs >= SLOW_TOOL_MS
          ? c.yellow(maxRaw)
          : c.dim(maxRaw)
      push(
        `  ${ptr} ${c.dim(caret)} ${sel ? c.bold(pLabel) : pLabel}  ${c.bold(callsStr)}  ${errStr}  ${failPctStr}  ${maxStr}`,
        row.key,
      )
      if (exp) {
        push(
          `        ${c.dim('Sample')} ${c.muted(clip(row.sampleCommand, Math.max(20, width - 38)))}  ${c.dim('·')}  ${c.dim('Avg')} ${c.dim(formatShortDuration(row.avgDurationMs))}  ${c.dim('·')}  ${c.dim('Sessions')} ${c.muted(String(row.sessions))}`,
          row.key,
        )
      }
    }
  }

  // 4. Unread context files (strictly neutral/informational — never yellow warning!).
  if (tables.unread.length > 0) {
    sectionNum++
    push('')
    push(
      `  ${c.dim(`[${sectionNum}]`)} ${c.bold(c.muted('Unread context files'))}  ${c.dim(`(${tables.unread.length} with 0 reads · sorted by ${state.overviewSort.unread})`)}`,
    )
    const pathW = Math.min(48, Math.max(20, width - 38))
    push(
      `      ${padVisual(sortMark(state.overviewSort.unread === 'path', 'Path'), pathW)}  ${c.dim('Kind'.padEnd(8))}  ${padVisualStart(sortMark(state.overviewSort.unread === 'tokens', 'Lazy tok'), 11)}`,
    )
    for (const row of tables.unread) {
      const sel = row.key === selectedKey
      const exp = expandedKeys.has(row.key)
      const ptr = sel ? c.blue('❯') : ' '
      const caret = exp ? '▾' : '▸'
      const pLabel = clip(row.path, pathW).padEnd(pathW)
      const tokStr = `~${formatNum(row.lazyTokens)} tok`.padStart(11)
      push(
        `  ${ptr} ${c.dim(caret)} ${sel ? c.bold(pLabel) : c.muted(pLabel)}  ${c.dim(row.kind.padEnd(8))}  ${c.dim(tokStr)}`,
        row.key,
      )
      if (exp) {
        push(
          `        ${c.dim('0 reads across this window (progressive disclosure: on-demand docs stay unread when not needed)')}`,
          row.key,
        )
      }
    }
  }

  if (r.thrashFiles.length > 0) {
    push('')
    push(`  ${c.bold(c.brand('Most re-edited files (thrash)'))}`)
    for (const f of r.thrashFiles) {
      push(
        `      ${f.path.padEnd(44)} max ${plural(f.maxEditsInSession, 'edit')}/session (${f.totalEdits} total)`,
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
