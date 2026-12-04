// `reeval sessions`: zero-config insights from local metadata-only sessions,
// plus optional spec evaluation when `.reeval/specs.json` or `--spec` is configured.
import { existsSync } from 'node:fs'
import { redactSecrets } from '../redact.ts'
import { formatDuration, plural } from '../text.ts'
import {
  listAgentsForSessions,
  listEventsForSessions,
  listSessions,
  openSessionsDb,
  readLatestSnapshotHash,
  readSnapshotFiles,
} from './db.ts'
import { drainPendingSpools } from './hook.ts'
import {
  normalizeToolDisplayName,
  resolveRepoRoot,
  sessionsDbPath,
  summarizeShellProgram,
  synthesizeFallbackTitle,
} from './paths.ts'
import { snapshotContext } from './snapshot.ts'
import { evaluateSpec, loadRepoSpecs, resolveSpec, type SpecEvaluationSummary } from './spec.ts'
import type {
  ContextFileSnapshot,
  NormalizedEvent,
  SessionAgentRecord,
  SessionHarness,
  SessionRecord,
  SessionSubagentUsage,
} from './types.ts'

const SLOW_TOOL_CALL_MS = 10_000
const IDLE_DIVIDER_MIN_MS = 5_000
const PLAIN_UNREAD_CAP = 5

const SYNTHETIC_READ_REASONS = new Set([
  'frontmatter_always_apply',
  'frontmatter_glob_match',
  'instructions_loaded',
  'attachment',
])

export type ReadDocStat = {
  path: string
  kind: ContextFileSnapshot['kind'] | 'other'
  reads: number
  sessions: number
  sessionPct: number
  estTokensTotal: number
}

export type DeadAssetStat = {
  path: string
  kind: ContextFileSnapshot['kind']
  eagerTokensClaude: number
  eagerTokensCursor: number
  lazyTokens: number
}

export type ToolBreakdownStat = {
  tool: string
  calls: number
  errors: number
  avgDurationMs: number | null
  maxDurationMs: number | null
}

export type ShellProgramStat = {
  program: string
  calls: number
  errors: number
  failureRatePct: number
  avgDurationMs: number | null
  maxDurationMs: number | null
}

export type FailingCommandStat = {
  program: string
  failures: number
  total: number
  failureRatePct: number
  sampleCommand: string
}

export type SlowToolCallStat = {
  sessionId: string
  harness: SessionHarness
  tool: string
  /** Program name for `shell_exec`, normalized path for file tools, or tool name; never raw args. */
  label: string
  durationMs: number
  ok: boolean | null
}

export type ThrashFileStat = {
  path: string
  sessionsWithThrash: number
  maxEditsInSession: number
  totalEdits: number
}

export type OutlierSessionStat = {
  sessionId: string
  harness: SessionHarness
  model: string | null
  turns: number
  durationMs: number | null
  lazyTokensRead: number
  toolErrors: number
  reasons: string[]
}

export type SessionContextItem = {
  path: string
  status: 'eager' | 'read' | 'unread'
  reads: number
  estTokens: number
}

export type SessionSkillItem = {
  name: string
  path?: string
  status: 'read' | 'unread'
  reads: number
  estTokens: number
}

export type SessionReportItem = {
  sessionId: string
  harness: SessionHarness
  model: string | null
  title: string
  /** Present when the session ran in a linked git worktree (`worktreePath !== repoRoot`). */
  worktreePath?: string
  startedAt: string
  endedAt: string | null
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
  bundleModified: boolean
  /** Subagents the session spawned; their tool calls are in the session's totals. */
  subagents: number
  /**
   * Whether the session's tokens and cost count its subagents. `missing` means they leave some
   * out (Cursor reports no subagent usage), so the session used more than they say. Absent when
   * it spawned none.
   */
  subagentUsage?: SessionSubagentUsage
  /** Populated when `verbose: true` (`--verbose` / `-v`): each subagent, in start order. */
  agents?: Array<Omit<SessionAgentRecord, 'sessionId'>>
  /** Populated when `verbose: true` (`--verbose` / `-v`). */
  context?: SessionContextItem[]
  /** Populated when `verbose: true` (`--verbose` / `-v`). */
  skills?: SessionSkillItem[]
  /** Populated when `verbose: true` (`--verbose` / `-v`). */
  events?: NormalizedEvent[]
}

export type SessionsReport = {
  repoRoot: string
  since: string | null
  harnessFilter: SessionHarness | null
  totalSessions: number
  harnessSplit: Record<SessionHarness, { count: number; pct: number }>
  models: Array<{ model: string; sessions: number; pct: number }>
  medianTurns: number
  medianDurationMs: number | null
  totalToolCalls: number
  totalToolErrors: number
  toolErrorRatePct: number
  totalCostUsd: number | null
  toolBreakdown: ToolBreakdownStat[]
  topShellPrograms: ShellProgramStat[]
  slowToolCalls: SlowToolCallStat[]
  contextTokens: {
    medianEagerClaude: number | null
    medianEagerCursor: number | null
    latestLazyAvailable: number
    medianLazyRead: number
    maxLazyRead: number
    distinctBundleHashes: number
    midSessionBundleEdits: number
  }
  topReadDocs: ReadDocStat[]
  deadAssets: DeadAssetStat[]
  topFailingCommands: FailingCommandStat[]
  thrashFiles: ThrashFileStat[]
  outliers: OutlierSessionStat[]
  sessions: SessionReportItem[]
  spec: SpecEvaluationSummary | null
  /**
   * What a reader must know before trusting the totals, such as sessions whose tokens and cost
   * leave out their subagents' usage. Empty when there's nothing to say.
   */
  warnings: string[]
}

function median(values: readonly number[]): number {
  if (!values.length) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 0
    ? Math.round(((sorted[mid - 1] as number) + (sorted[mid] as number)) / 2)
    : (sorted[mid] as number)
}

function pct(part: number, total: number): number {
  if (total <= 0) return 0
  return Math.round((part / total) * 1000) / 10
}

/** One subagent on a line: type, label, duration, tools, tokens and okf reads, then its state. */
function formatAgentLine(a: Omit<SessionAgentRecord, 'sessionId'>): string {
  const tokens =
    a.inputTokens === null
      ? ['tokens n/a (not reported)']
      : [
          `in ~${formatNum(a.inputTokens + (a.cacheReadTokens ?? 0) + (a.cacheWriteTokens ?? 0))}`,
          `out ~${formatNum(a.outputTokens ?? 0)}`,
        ]
  const parts = [
    `${a.agentType ?? 'agent'}${a.description ? `: ${a.description}` : ''}`,
    a.durationMs !== null ? formatDuration(a.durationMs) : 'active',
    `${plural(a.toolCalls, 'tool')}${a.toolErrors > 0 ? ` (${a.toolErrors} err)` : ''}`,
    ...tokens,
    `lazy ~${formatNum(a.lazyTokensRead)}`,
  ]
  if (a.background) parts.push('background')
  if (!a.finished) parts.push('unfinished')
  return parts.join(' · ')
}

const HARNESS_NAMES: Record<SessionHarness, string> = {
  'claude-code': 'Claude Code',
  cursor: 'Cursor',
}

/** One warning per harness whose sessions' tokens and cost leave out subagent usage. */
function subagentUsageWarnings(sessions: readonly SessionRecord[]): string[] {
  const missing = new Map<SessionHarness, { sessions: number; subagents: number }>()
  for (const s of sessions) {
    if (s.subagentUsage !== 'missing') continue
    const entry = missing.get(s.harness) ?? { sessions: 0, subagents: 0 }
    entry.sessions++
    entry.subagents += s.subagentCount ?? 0
    missing.set(s.harness, entry)
  }
  return [...missing].map(([harness, n]) => {
    const name = HARNESS_NAMES[harness]
    return `Tokens and cost leave out ${plural(n.subagents, `${name} subagent`)} in ${plural(n.sessions, 'session')}: ${name} doesn't report subagent usage, so those sessions used more than recorded. Don't compare their tokens or cost with other harnesses.`
  })
}

function formatNum(n: number): string {
  return n.toLocaleString('en-US')
}

function formatSlowDuration(ms: number): string {
  if (ms >= 60_000) return formatDuration(ms)
  return `${(ms / 1000).toFixed(1)}s`
}

/**
 * Lazy tokens available from a file given which harnesses actually ran in this report window.
 * Rules files eagerly loaded by an active harness contribute 0 lazy tokens so they are never
 * double-counted across `Eager at start` and `Lazy available` / unread files.
 */
function effectiveLazyTokens(
  file: ContextFileSnapshot,
  hasClaude: boolean,
  hasCursor: boolean,
): number {
  if (file.kind === 'mcp') return 0
  if (file.kind === 'rules' || file.kind === 'doc' || file.kind === 'spec_doc') {
    if ((file.eagerTokensClaude > 0 && hasClaude) || (file.eagerTokensCursor > 0 && hasCursor)) {
      return 0
    }
  }
  return file.lazyTokens
}

/** Whether a normalized session path is a repo-local markdown doc (excludes external & node_modules). */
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
  if (
    path === 'node_modules' ||
    path.startsWith('node_modules/') ||
    path.includes('/node_modules/')
  ) {
    return false
  }
  return true
}

function formatShortDuration(ms: number | null): string {
  if (ms === null || ms < 0) return '—'
  if (ms < 1000) return `${Math.round(ms)}ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`
  return formatDuration(ms)
}

const pad2 = (n: number) => String(n).padStart(2, '0')

function formatClockHHMM(ts: string): string {
  const ms = Date.parse(ts)
  if (!Number.isFinite(ms)) return '--:--'
  const d = new Date(ms)
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`
}

function formatClockHHMMSS(ts: string): string {
  const ms = Date.parse(ts)
  if (!Number.isFinite(ms)) return '--:--:--'
  const d = new Date(ms)
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`
}

const clipText = (text: string, max: number): string =>
  max <= 1 ? '' : text.length > max ? `${text.slice(0, max - 1)}…` : text

function isContextRelevantToHarness(f: ContextFileSnapshot, harness: SessionHarness): boolean {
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

function buildSessionContextAndSkills(
  harness: SessionHarness,
  events: readonly NormalizedEvent[],
  snapshotFiles: readonly ContextFileSnapshot[],
): { context: SessionContextItem[]; skills: SessionSkillItem[] } {
  const snapshotByPath = new Map(snapshotFiles.map((f) => [f.path, f]))
  const docReads = new Map<string, { reads: number; estTokens: number }>()
  const skillReads = new Map<string, { path?: string; reads: number; estTokens: number }>()

  for (const e of events) {
    if (e.type === 'file_read' && e.path) {
      const snap = snapshotByPath.get(e.path)
      const isContext = !!snap || e.isLazyDoc || !!e.skillName || isRepoLocalMarkdown(e.path)
      if (
        isContext &&
        e.loadReason !== 'frontmatter_always_apply' &&
        e.loadReason !== 'attachment'
      ) {
        const isSkill = !!e.skillName || snap?.kind === 'skill'
        if (isSkill) {
          const name = e.skillName ?? snap?.skillName ?? e.path
          const prev = skillReads.get(name) ?? { path: e.path, reads: 0, estTokens: 0 }
          prev.reads++
          prev.estTokens += e.estTokens ?? 0
          skillReads.set(name, prev)
        } else {
          const prev = docReads.get(e.path) ?? { reads: 0, estTokens: 0 }
          prev.reads++
          prev.estTokens += e.estTokens ?? 0
          docReads.set(e.path, prev)
        }
      }
    } else if (e.type === 'skill_load' && e.skillName && !e.path) {
      const prev = skillReads.get(e.skillName) ?? { reads: 0, estTokens: 0 }
      prev.reads++
      skillReads.set(e.skillName, prev)
    }
  }

  const contextByPath = new Map<string, SessionContextItem>()
  const skillByName = new Map<string, SessionSkillItem>()

  for (const snap of snapshotFiles) {
    if (snap.kind === 'mcp') continue
    if (snap.kind === 'skill') {
      const name = snap.skillName ?? snap.path
      const read = skillReads.get(name)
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
    const read = docReads.get(snap.path)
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
    } else if (snap.lazyTokens > 0 && isContextRelevantToHarness(snap, harness)) {
      contextByPath.set(snap.path, {
        path: snap.path,
        status: 'unread',
        reads: 0,
        estTokens: snap.lazyTokens,
      })
    }
  }

  for (const [path, r] of docReads) {
    if (!contextByPath.has(path)) {
      contextByPath.set(path, { path, status: 'read', reads: r.reads, estTokens: r.estTokens })
    }
  }
  for (const [name, r] of skillReads) {
    if (!skillByName.has(name)) {
      skillByName.set(name, {
        name,
        ...(r.path ? { path: r.path } : {}),
        status: 'read',
        reads: r.reads,
        estTokens: r.estTokens,
      })
    }
  }

  const contextOrder: Record<SessionContextItem['status'], number> = {
    eager: 0,
    read: 1,
    unread: 2,
  }
  const skillOrder: Record<SessionSkillItem['status'], number> = { read: 0, unread: 1 }

  return {
    context: [...contextByPath.values()].sort(
      (a, b) =>
        contextOrder[a.status] - contextOrder[b.status] ||
        b.reads - a.reads ||
        b.estTokens - a.estTokens ||
        a.path.localeCompare(b.path),
    ),
    skills: [...skillByName.values()].sort(
      (a, b) =>
        skillOrder[a.status] - skillOrder[b.status] ||
        b.reads - a.reads ||
        b.estTokens - a.estTokens ||
        a.name.localeCompare(b.name),
    ),
  }
}

export function buildSessionsReport(options: {
  cwd: string
  dbPath?: string
  env?: NodeJS.ProcessEnv
  sinceIso?: string
  sinceLabel?: string
  harness?: SessionHarness
  specRef?: string
  verbose?: boolean
}): SessionsReport {
  const repoRoot = resolveRepoRoot(options.cwd)
  const dbPath = options.dbPath ?? sessionsDbPath(options.env)
  const spec = resolveSpec(repoRoot, options.specRef)

  // Flush any pending/active Cursor spools before querying SQLite.
  drainPendingSpools(repoRoot, dbPath)

  if (!existsSync(dbPath)) {
    return emptyReport(
      repoRoot,
      options.sinceLabel ?? null,
      options.harness ?? null,
      spec?.name ?? null,
    )
  }

  const db = openSessionsDb(dbPath)
  try {
    const sessions = listSessions(db, repoRoot, {
      ...(options.sinceIso ? { sinceIso: options.sinceIso } : {}),
      ...(options.harness ? { harness: options.harness } : {}),
    })
    const eventsBySession = listEventsForSessions(
      db,
      sessions.map((s) => s.sessionId),
    )
    const agentsBySession = options.verbose
      ? listAgentsForSessions(
          db,
          sessions.map((s) => s.sessionId),
        )
      : new Map<string, SessionAgentRecord[]>()

    // Latest context snapshot (from DB, falling back to live disk snapshot if DB has none).
    const latestHash = readLatestSnapshotHash(db, repoRoot)
    const snapshotFiles: ContextFileSnapshot[] = latestHash
      ? readSnapshotFiles(db, repoRoot, latestHash)
      : snapshotContext(repoRoot, spec ? [spec] : loadRepoSpecs(repoRoot)).files
    const fileKindByPath = new Map(snapshotFiles.map((f) => [f.path, f.kind]))

    const totalSessions = sessions.length
    const claudeCount = sessions.filter((s) => s.harness === 'claude-code').length
    const cursorCount = sessions.filter((s) => s.harness === 'cursor').length
    const hasClaude = claudeCount > 0
    const hasCursor = cursorCount > 0

    // Models breakdown.
    const modelCounts = new Map<string, number>()
    for (const s of sessions) {
      const m = s.model ?? '(unknown)'
      modelCounts.set(m, (modelCounts.get(m) ?? 0) + 1)
    }
    const models = [...modelCounts.entries()]
      .map(([model, count]) => ({ model, sessions: count, pct: pct(count, totalSessions) }))
      .sort((a, b) => b.sessions - a.sessions || a.model.localeCompare(b.model))

    const medianTurns = median(sessions.map((s) => s.turns))
    const durations = sessions
      .map((s) => s.durationMs)
      .filter((d): d is number => d !== null && d >= 0)
    const medianDurationMs = durations.length ? median(durations) : null

    const totalToolCalls = sessions.reduce((acc, s) => acc + s.toolCalls, 0)
    const totalToolErrors = sessions.reduce((acc, s) => acc + s.toolErrors, 0)
    const priced = sessions.filter((s) => s.costUsd !== null)
    const totalCostUsd = priced.length
      ? Math.round(priced.reduce((acc, s) => acc + (s.costUsd ?? 0), 0) * 1e4) / 1e4
      : null

    // Context tokens summary: compute `latestLazyAvailable` directly from `snapshotFiles`
    // using the exact same `effectiveLazyTokens` definition as `deadAssets` so the two
    // always satisfy `sum(deadAssets.lazyTokens) <= latestLazyAvailable`.
    const claudeEager = sessions
      .filter((s) => s.harness === 'claude-code')
      .map((s) => s.eagerTokens)
    const cursorEager = sessions.filter((s) => s.harness === 'cursor').map((s) => s.eagerTokens)
    const lazyReads = sessions.map((s) => s.lazyTokensRead)
    const latestLazyAvailable = snapshotFiles.reduce(
      (acc, f) => acc + effectiveLazyTokens(f, hasClaude, hasCursor),
      0,
    )
    const distinctHashes = new Set(
      sessions.map((s) => s.bundleHashStart).filter((h): h is string => !!h),
    )
    const midSessionBundleEdits = sessions.filter((s) => s.bundleModified).length

    // Top-read docs/skills and dead/unread assets (0 reads).
    const docStats = new Map<
      string,
      { reads: number; sessions: Set<string>; estTokensTotal: number; kind: ReadDocStat['kind'] }
    >()
    const readPaths = new Set<string>()
    const loadedSkills = new Set<string>()

    // Tool breakdown, shell programs, failing commands, slow tool calls.
    const toolStats = new Map<
      string,
      { calls: number; errors: number; durSum: number; durCount: number; maxDur: number | null }
    >()
    const cmdStats = new Map<
      string,
      {
        failures: number
        total: number
        durSum: number
        durCount: number
        maxDur: number | null
        sampleCommand: string
      }
    >()
    const slowCalls: SlowToolCallStat[] = []

    // Thrash files (edited >1 time in a single session).
    const thrashMap = new Map<
      string,
      { sessionsWithThrash: number; maxEditsInSession: number; totalEdits: number }
    >()

    const sessionItems: SessionReportItem[] = []

    for (const s of sessions) {
      const events = eventsBySession.get(s.sessionId) ?? []
      const sessionEdits = new Map<string, number>()

      for (const e of events) {
        const failed =
          e.ok === false || (e.exitCode !== undefined && e.exitCode !== null && e.exitCode !== 0)

        // Count real tool invocations (excluding synthetic hook events & secondary skill_file_read).
        const isRealToolEvent =
          !!e.tool &&
          e.type !== 'session_start' &&
          e.type !== 'session_end' &&
          e.type !== 'turn_start' &&
          e.tool !== 'afterFileEdit' &&
          !(e.type === 'file_read' && e.loadReason && SYNTHETIC_READ_REASONS.has(e.loadReason)) &&
          !(e.type === 'skill_load' && e.loadReason === 'skill_file_read')

        let shellProg: string | undefined
        if (e.type === 'shell_exec') {
          shellProg = e.command ? summarizeShellProgram(e.command) : e.program || '(shell)'
        }

        if (isRealToolEvent && e.tool) {
          const toolName = normalizeToolDisplayName(e.tool, e.type)
          const tEntry = toolStats.get(toolName) ?? {
            calls: 0,
            errors: 0,
            durSum: 0,
            durCount: 0,
            maxDur: null,
          }
          tEntry.calls++
          if (failed) tEntry.errors++
          if (e.durationMs !== undefined && e.durationMs >= 0) {
            tEntry.durSum += e.durationMs
            tEntry.durCount++
            tEntry.maxDur =
              tEntry.maxDur === null ? e.durationMs : Math.max(tEntry.maxDur, e.durationMs)
          }
          toolStats.set(toolName, tEntry)

          if (e.durationMs !== undefined && e.durationMs >= SLOW_TOOL_CALL_MS) {
            const label =
              e.type === 'shell_exec'
                ? (shellProg ?? toolName)
                : (e.type === 'file_read' || e.type === 'file_edit') && e.path
                  ? e.path
                  : e.type === 'skill_load' && e.skillName
                    ? e.skillName
                    : e.detail
                      ? e.detail
                      : toolName
            slowCalls.push({
              sessionId: s.sessionId,
              harness: s.harness,
              tool: toolName,
              label,
              durationMs: e.durationMs,
              ok: e.ok ?? null,
            })
          }
        }

        if (e.type === 'file_read' && e.path) {
          const isRepoMd = isRepoLocalMarkdown(e.path)
          const isContextAsset =
            fileKindByPath.has(e.path) || e.isLazyDoc || !!e.skillName || isRepoMd
          readPaths.add(e.path)
          if (e.skillName) loadedSkills.add(e.skillName)
          // Exclude always-applied rules and per-turn auto-attachments from Top-read docs/skills
          // so repeated prompt attachments (e.g. Cursor attaching AGENTS.md every turn) do not
          // inflate lazy read counts.
          if (
            isContextAsset &&
            e.loadReason !== 'frontmatter_always_apply' &&
            e.loadReason !== 'attachment'
          ) {
            const entry = docStats.get(e.path) ?? {
              reads: 0,
              sessions: new Set<string>(),
              estTokensTotal: 0,
              kind: fileKindByPath.get(e.path) ?? (isRepoMd ? 'doc' : 'other'),
            }
            entry.reads++
            entry.sessions.add(s.sessionId)
            entry.estTokensTotal += e.estTokens ?? 0
            docStats.set(e.path, entry)
          }
        } else if (e.type === 'skill_load' && e.skillName) {
          loadedSkills.add(e.skillName)
          const key = e.path ?? `skill:${e.skillName}`
          readPaths.add(key)
          if (!e.path) {
            const entry = docStats.get(key) ?? {
              reads: 0,
              sessions: new Set<string>(),
              estTokensTotal: 0,
              kind: 'skill',
            }
            entry.reads++
            entry.sessions.add(s.sessionId)
            docStats.set(key, entry)
          }
        } else if (e.type === 'shell_exec') {
          const prog = shellProg ?? '(shell)'
          const entry = cmdStats.get(prog) ?? {
            failures: 0,
            total: 0,
            durSum: 0,
            durCount: 0,
            maxDur: null,
            sampleCommand: e.command ?? prog,
          }
          entry.total++
          if (e.durationMs !== undefined && e.durationMs >= 0) {
            entry.durSum += e.durationMs
            entry.durCount++
            entry.maxDur =
              entry.maxDur === null ? e.durationMs : Math.max(entry.maxDur, e.durationMs)
          }
          if (failed) {
            entry.failures++
            if (e.command) entry.sampleCommand = e.command
          }
          cmdStats.set(prog, entry)
        } else if (e.type === 'file_edit' && e.path) {
          sessionEdits.set(e.path, (sessionEdits.get(e.path) ?? 0) + 1)
        }
      }

      for (const [path, count] of sessionEdits) {
        if (count < 2) continue
        const entry = thrashMap.get(path) ?? {
          sessionsWithThrash: 0,
          maxEditsInSession: 0,
          totalEdits: 0,
        }
        entry.sessionsWithThrash++
        entry.totalEdits += count
        if (count > entry.maxEditsInSession) entry.maxEditsInSession = count
        thrashMap.set(path, entry)
      }

      const title = s.title || synthesizeFallbackTitle(s.gitBranch, events)
      const linkedWorktree = s.worktreePath && s.worktreePath !== s.repoRoot ? s.worktreePath : null
      const item: SessionReportItem = {
        sessionId: s.sessionId,
        harness: s.harness,
        model: s.model,
        title,
        ...(linkedWorktree ? { worktreePath: linkedWorktree } : {}),
        startedAt: s.startedAt,
        endedAt: s.endedAt,
        durationMs: s.durationMs,
        gitBranch: s.gitBranch,
        gitSha: s.gitSha,
        turns: s.turns,
        toolCalls: s.toolCalls,
        toolErrors: s.toolErrors,
        eagerTokens: s.eagerTokens,
        lazyTokensAvailable: s.lazyTokensAvailable,
        lazyTokensRead: s.lazyTokensRead,
        costUsd: s.costUsd,
        bundleHashStart: s.bundleHashStart,
        bundleModified: s.bundleModified,
        subagents: s.subagentCount ?? 0,
        ...(s.subagentUsage ? { subagentUsage: s.subagentUsage } : {}),
      }
      if (options.verbose) {
        item.agents = (agentsBySession.get(s.sessionId) ?? []).map(
          ({ sessionId: _sessionId, ...agent }) => agent,
        )
        const snapForSession =
          s.bundleHashStart && s.bundleHashStart !== latestHash
            ? readSnapshotFiles(db, repoRoot, s.bundleHashStart)
            : snapshotFiles
        const effectiveSnap = snapForSession.length > 0 ? snapForSession : snapshotFiles
        const { context, skills } = buildSessionContextAndSkills(s.harness, events, effectiveSnap)
        item.context = context
        item.skills = skills
        item.events = events.map((ev) =>
          ev.tool ? { ...ev, tool: normalizeToolDisplayName(ev.tool, ev.type) } : ev,
        )
      }
      sessionItems.push(item)
    }

    const toolBreakdown: ToolBreakdownStat[] = [...toolStats.entries()]
      .map(([tool, stat]) => ({
        tool,
        calls: stat.calls,
        errors: stat.errors,
        avgDurationMs: stat.durCount > 0 ? Math.round(stat.durSum / stat.durCount) : null,
        maxDurationMs: stat.maxDur,
      }))
      .sort((a, b) => b.calls - a.calls || b.errors - a.errors || a.tool.localeCompare(b.tool))
      .slice(0, 12)

    const topShellPrograms: ShellProgramStat[] = [...cmdStats.entries()]
      .map(([program, stat]) => ({
        program,
        calls: stat.total,
        errors: stat.failures,
        failureRatePct: pct(stat.failures, stat.total),
        avgDurationMs: stat.durCount > 0 ? Math.round(stat.durSum / stat.durCount) : null,
        maxDurationMs: stat.maxDur,
      }))
      .sort(
        (a, b) => b.calls - a.calls || b.errors - a.errors || a.program.localeCompare(b.program),
      )
      .slice(0, 12)

    const slowToolCalls: SlowToolCallStat[] = slowCalls
      .sort((a, b) => b.durationMs - a.durationMs || a.label.localeCompare(b.label))
      .slice(0, 8)

    const topReadDocs: ReadDocStat[] = [...docStats.entries()]
      .map(([path, stat]) => ({
        path,
        kind: stat.kind,
        reads: stat.reads,
        sessions: stat.sessions.size,
        sessionPct: pct(stat.sessions.size, totalSessions),
        estTokensTotal: stat.estTokensTotal,
      }))
      .sort(
        (a, b) =>
          b.reads - a.reads || b.estTokensTotal - a.estTokensTotal || a.path.localeCompare(b.path),
      )
      .slice(0, 10)

    const deadAssets: DeadAssetStat[] = snapshotFiles
      .filter(
        (f) =>
          f.kind === 'rules' || f.kind === 'skill' || f.kind === 'spec_doc' || f.kind === 'doc',
      )
      .map((f) => ({
        file: f,
        lazyTokens: effectiveLazyTokens(f, hasClaude, hasCursor),
      }))
      .filter(({ file, lazyTokens }) => {
        if (lazyTokens <= 0) return false
        if (readPaths.has(file.path)) return false
        if (file.skillName && loadedSkills.has(file.skillName)) return false
        return true
      })
      .map(({ file, lazyTokens }) => ({
        path: file.path,
        kind: file.kind,
        eagerTokensClaude: file.eagerTokensClaude,
        eagerTokensCursor: file.eagerTokensCursor,
        lazyTokens,
      }))
      .sort((a, b) => b.lazyTokens - a.lazyTokens || a.path.localeCompare(b.path))

    const topFailingCommands: FailingCommandStat[] = [...cmdStats.entries()]
      .filter(([, s]) => s.failures > 0)
      .map(([program, s]) => ({
        program,
        failures: s.failures,
        total: s.total,
        failureRatePct: pct(s.failures, s.total),
        sampleCommand: s.sampleCommand,
      }))
      .sort((a, b) => b.failures - a.failures || b.failureRatePct - a.failureRatePct)
      .slice(0, 10)

    const thrashFiles: ThrashFileStat[] = [...thrashMap.entries()]
      .map(([path, s]) => ({ path, ...s }))
      .sort((a, b) => b.maxEditsInSession - a.maxEditsInSession || b.totalEdits - a.totalEdits)
      .slice(0, 10)

    const outliers = detectOutliers(sessions, medianTurns, medianDurationMs, median(lazyReads))

    const specSummary = spec ? evaluateSpec(sessions, eventsBySession, spec) : null

    return {
      repoRoot,
      since: options.sinceLabel ?? null,
      harnessFilter: options.harness ?? null,
      totalSessions,
      harnessSplit: {
        'claude-code': { count: claudeCount, pct: pct(claudeCount, totalSessions) },
        cursor: { count: cursorCount, pct: pct(cursorCount, totalSessions) },
      },
      models,
      medianTurns,
      medianDurationMs,
      totalToolCalls,
      totalToolErrors,
      toolErrorRatePct: pct(totalToolErrors, totalToolCalls),
      totalCostUsd,
      warnings: subagentUsageWarnings(sessions),
      toolBreakdown,
      topShellPrograms,
      slowToolCalls,
      contextTokens: {
        medianEagerClaude: claudeEager.length ? median(claudeEager) : null,
        medianEagerCursor: cursorEager.length ? median(cursorEager) : null,
        latestLazyAvailable,
        medianLazyRead: median(lazyReads),
        maxLazyRead: lazyReads.length ? Math.max(...lazyReads) : 0,
        distinctBundleHashes: distinctHashes.size,
        midSessionBundleEdits,
      },
      topReadDocs,
      deadAssets,
      topFailingCommands,
      thrashFiles,
      outliers,
      sessions: sessionItems,
      spec: specSummary,
    }
  } finally {
    db.close()
  }
}

function detectOutliers(
  sessions: readonly SessionRecord[],
  medianTurns: number,
  medianDurationMs: number | null,
  medianLazyRead: number,
): OutlierSessionStat[] {
  const out: OutlierSessionStat[] = []
  const turnCutoff = Math.max(8, medianTurns * 2)
  const durationCutoff = Math.max(10 * 60_000, (medianDurationMs ?? 0) * 2.5)
  const lazyCutoff = Math.max(15_000, medianLazyRead * 2.5)

  for (const s of sessions) {
    const reasons: string[] = []
    if (s.turns >= turnCutoff) reasons.push(`high turns (${s.turns})`)
    if (s.durationMs !== null && s.durationMs >= durationCutoff) {
      reasons.push(`long duration (${formatDuration(s.durationMs)})`)
    }
    if (s.lazyTokensRead >= lazyCutoff) {
      reasons.push(`heavy lazy context (~${formatNum(s.lazyTokensRead)} tok)`)
    }
    if (s.toolErrors >= 3 || (s.toolCalls >= 4 && s.toolErrors / s.toolCalls >= 0.25)) {
      reasons.push(`tool errors (${s.toolErrors}/${s.toolCalls})`)
    }
    if (reasons.length > 0) {
      out.push({
        sessionId: s.sessionId,
        harness: s.harness,
        model: s.model,
        turns: s.turns,
        durationMs: s.durationMs,
        lazyTokensRead: s.lazyTokensRead,
        toolErrors: s.toolErrors,
        reasons,
      })
    }
  }
  return out
    .sort(
      (a, b) =>
        b.reasons.length - a.reasons.length ||
        b.lazyTokensRead - a.lazyTokensRead ||
        b.turns - a.turns,
    )
    .slice(0, 8)
}

function emptyReport(
  repoRoot: string,
  since: string | null,
  harnessFilter: SessionHarness | null,
  specName: string | null,
): SessionsReport {
  return {
    repoRoot,
    since,
    harnessFilter,
    totalSessions: 0,
    harnessSplit: {
      'claude-code': { count: 0, pct: 0 },
      cursor: { count: 0, pct: 0 },
    },
    models: [],
    medianTurns: 0,
    medianDurationMs: null,
    totalToolCalls: 0,
    totalToolErrors: 0,
    toolErrorRatePct: 0,
    totalCostUsd: null,
    warnings: [],
    toolBreakdown: [],
    topShellPrograms: [],
    slowToolCalls: [],
    contextTokens: {
      medianEagerClaude: null,
      medianEagerCursor: null,
      latestLazyAvailable: 0,
      medianLazyRead: 0,
      maxLazyRead: 0,
      distinctBundleHashes: 0,
      midSessionBundleEdits: 0,
    },
    topReadDocs: [],
    deadAssets: [],
    topFailingCommands: [],
    thrashFiles: [],
    outliers: [],
    sessions: [],
    spec: specName
      ? {
          specName,
          sessionsEvaluated: 0,
          commissionErrorCount: 0,
          omissionEligibleCount: 0,
          omissionErrorCount: 0,
          wrongValidationCount: 0,
          wrongValidationPct: 0,
          byHarness: {},
          bySlice: {},
          verdicts: [],
          remarks: [],
        }
      : null,
  }
}

type TableAlign = 'left' | 'right'

function renderPlainTable(
  headers: readonly string[],
  rows: readonly (readonly string[])[],
  align: readonly TableAlign[],
  indent = '  ',
): string[] {
  const widths = headers.map((h, i) => {
    let w = h.length
    for (const row of rows) {
      const cell = row[i] ?? ''
      if (cell.length > w) w = cell.length
    }
    return w
  })
  const formatRow = (cells: readonly string[]) =>
    indent +
    cells
      .map((cell, i) => {
        const w = widths[i] ?? cell.length
        return align[i] === 'right' ? cell.padStart(w) : cell.padEnd(w)
      })
      .join('  ')
      .trimEnd()
  const out: string[] = [formatRow(headers)]
  out.push(indent + widths.map((w) => '─'.repeat(w)).join('  '))
  for (const row of rows) out.push(formatRow(row))
  return out
}

function escapeMdCell(s: string): string {
  return s.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ')
}

function renderMarkdownTable(
  headers: readonly string[],
  rows: readonly (readonly string[])[],
  align: readonly TableAlign[],
): string[] {
  const out: string[] = []
  out.push(`| ${headers.map(escapeMdCell).join(' | ')} |`)
  out.push(`| ${align.map((a) => (a === 'right' ? '---:' : '---')).join(' | ')} |`)
  for (const row of rows) {
    out.push(`| ${row.map(escapeMdCell).join(' | ')} |`)
  }
  return out
}

function formatEventTarget(ev: NormalizedEvent): string {
  switch (ev.type) {
    case 'session_start':
      return ev.detail || 'session started'
    case 'session_end':
      return ev.detail || 'session ended'
    case 'turn_start':
      return ev.detail || 'turn'
    case 'file_read': {
      const target = ev.path || '(file)'
      const extra: string[] = []
      if (ev.skillName) extra.push(`skill:${ev.skillName}`)
      if (ev.estTokens !== undefined && ev.estTokens > 0)
        extra.push(`~${formatNum(ev.estTokens)} tok`)
      return extra.length > 0 ? `${target} (${extra.join(', ')})` : target
    }
    case 'file_edit':
      return ev.path || '(file)'
    case 'skill_load':
      return ev.skillName && ev.path
        ? `${ev.skillName} (${ev.path})`
        : ev.skillName || ev.path || '(skill)'
    case 'shell_exec': {
      const cmd = ev.command || ev.program || '(shell)'
      return ev.exitCode !== undefined && ev.exitCode !== null && ev.exitCode !== 0
        ? `${cmd} (exit ${ev.exitCode})`
        : cmd
    }
    case 'tool_call':
      return ev.detail || ''
  }
}

type TimelineLineItem =
  | { kind: 'turn'; turnNum: number; ts: string; label?: string }
  | {
      kind: 'event'
      ts: string
      status: 'ok' | 'err' | 'neutral'
      tool: string
      target: string
      duration: string
    }

function buildVerboseTimelineItems(events: readonly NormalizedEvent[]): TimelineLineItem[] {
  const items: TimelineLineItem[] = []
  const hasExplicitTurns = events.some((e) => e.type === 'turn_start')
  let turnCounter = 0
  let lastEventMs: number | null = null

  for (const ev of events) {
    if (
      ev.tool === 'afterFileEdit' ||
      (ev.type === 'file_read' && ev.loadReason && SYNTHETIC_READ_REASONS.has(ev.loadReason)) ||
      (ev.type === 'skill_load' && ev.loadReason === 'skill_file_read')
    ) {
      continue
    }

    if (ev.type === 'turn_start') {
      turnCounter++
      items.push({
        kind: 'turn',
        turnNum: turnCounter,
        ts: formatClockHHMMSS(ev.ts),
        label: ev.detail ? clipText(ev.detail, 72) : undefined,
      })
      const ms = Date.parse(ev.ts)
      if (Number.isFinite(ms)) lastEventMs = ms
      continue
    }

    const evMs = Date.parse(ev.ts)
    if (!hasExplicitTurns && ev.type !== 'session_start' && ev.type !== 'session_end') {
      if (turnCounter === 0) {
        turnCounter = 1
        items.push({
          kind: 'turn',
          turnNum: turnCounter,
          ts: formatClockHHMMSS(ev.ts),
        })
      } else if (
        lastEventMs !== null &&
        Number.isFinite(evMs) &&
        evMs - lastEventMs >= IDLE_DIVIDER_MIN_MS
      ) {
        turnCounter++
        items.push({
          kind: 'turn',
          turnNum: turnCounter,
          ts: formatClockHHMMSS(ev.ts),
        })
      }
    }
    if (Number.isFinite(evMs)) lastEventMs = evMs

    const failed =
      ev.ok === false || (ev.exitCode !== undefined && ev.exitCode !== null && ev.exitCode !== 0)
    const status: 'ok' | 'err' | 'neutral' =
      ev.type === 'session_start' || ev.type === 'session_end' ? 'neutral' : failed ? 'err' : 'ok'
    const tool = normalizeToolDisplayName(ev.tool, ev.type)
    const target = clipText(formatEventTarget(ev), 96)
    const duration =
      ev.durationMs !== undefined && ev.durationMs >= 0 ? formatShortDuration(ev.durationMs) : ''

    items.push({
      kind: 'event',
      ts: formatClockHHMMSS(ev.ts),
      status,
      tool,
      target,
      duration,
    })
  }
  return items
}

export function formatSessionsReport(r: SessionsReport, options?: { verbose?: boolean }): string {
  const verbose = Boolean(options?.verbose)
  const lines: string[] = []
  const scope = [
    r.since ? `since ${r.since}` : null,
    r.harnessFilter ? `harness=${r.harnessFilter}` : null,
  ]
    .filter(Boolean)
    .join(', ')
  lines.push(`reeval sessions${scope ? ` (${scope})` : ''}`)
  lines.push(`Repo: ${r.repoRoot}`)

  if (r.totalSessions === 0) {
    lines.push(
      '',
      'No sessions recorded yet.',
      'Run `reeval sessions init` to install fail-open Claude Code and Cursor hooks.',
    )
    return lines.join('\n')
  }

  // Overview
  const cc = r.harnessSplit['claude-code']
  const cur = r.harnessSplit.cursor
  lines.push(
    '',
    'Overview',
    `  Sessions:       ${r.totalSessions}  (claude-code: ${cc.count} [${cc.pct}%], cursor: ${cur.count} [${cur.pct}%])`,
    `  Median turns:   ${r.medianTurns}${r.medianDurationMs !== null ? `  |  Median active duration: ${formatDuration(r.medianDurationMs)}` : ''}`,
    `  Tool calls:     ${formatNum(r.totalToolCalls)}  (${plural(r.totalToolErrors, 'error')}, ${r.toolErrorRatePct}%)${r.totalCostUsd !== null ? `  |  Cost: $${r.totalCostUsd.toFixed(3)}` : ''}`,
    ...r.warnings.map((w) => `  Warning:        ${w}`),
  )
  if (r.models.length > 0) {
    const modelLine = r.models.map((m) => `${m.model} (${m.sessions})`).join(', ')
    lines.push(`  Models:         ${modelLine}`)
  }

  // Tool breakdown table
  if (r.toolBreakdown.length > 0) {
    lines.push('', 'Tool breakdown')
    lines.push(
      ...renderPlainTable(
        ['Tool', 'Calls', 'Errors', 'Avg dur', 'Max dur'],
        r.toolBreakdown.map((t) => [
          t.tool,
          formatNum(t.calls),
          formatNum(t.errors),
          formatShortDuration(t.avgDurationMs),
          formatShortDuration(t.maxDurationMs),
        ]),
        ['left', 'right', 'right', 'right', 'right'],
      ),
    )
  }

  // Shell commands table
  if (r.topShellPrograms.length > 0) {
    lines.push('', 'Shell commands')
    lines.push(
      ...renderPlainTable(
        ['Program', 'Calls', 'Errors', 'Fail %', 'Max dur'],
        r.topShellPrograms.map((p) => [
          p.program,
          formatNum(p.calls),
          formatNum(p.errors),
          `${p.failureRatePct}%`,
          formatShortDuration(p.maxDurationMs),
        ]),
        ['left', 'right', 'right', 'right', 'right'],
      ),
    )
  }

  // Context budget
  const eagerParts = [
    r.contextTokens.medianEagerClaude !== null
      ? `claude-code ~${formatNum(r.contextTokens.medianEagerClaude)} tok`
      : null,
    r.contextTokens.medianEagerCursor !== null
      ? `cursor ~${formatNum(r.contextTokens.medianEagerCursor)} tok`
      : null,
  ].filter(Boolean)
  lines.push(
    '',
    'Context tokens (eager vs lazy)',
    `  Eager at start: ${eagerParts.join('  |  ') || '0 tok'}`,
    `  Lazy available: ~${formatNum(r.contextTokens.latestLazyAvailable)} tok  |  Lazy read: median ~${formatNum(r.contextTokens.medianLazyRead)} tok (max ~${formatNum(r.contextTokens.maxLazyRead)} tok)`,
    `  Bundle hashes:  ${r.contextTokens.distinctBundleHashes} distinct  |  Mid-session edits: ${r.contextTokens.midSessionBundleEdits}`,
  )

  // Files & docs read table
  if (r.topReadDocs.length > 0) {
    lines.push('', 'Files & docs read')
    lines.push(
      ...renderPlainTable(
        ['Path', 'Kind', 'Reads', 'Sessions', 'Est tok'],
        r.topReadDocs.map((d) => [
          d.path,
          d.kind,
          formatNum(d.reads),
          `${d.sessions}/${r.totalSessions} (${d.sessionPct}%)`,
          d.estTokensTotal > 0 ? `~${formatNum(d.estTokensTotal)}` : '—',
        ]),
        ['left', 'left', 'right', 'right', 'right'],
      ),
    )
  }

  // Unread context files (neutral phrasing)
  if (r.deadAssets.length > 0) {
    lines.push('', `Unread context files (0 reads across ${plural(r.totalSessions, 'session')})`)
    const shown = verbose ? r.deadAssets : r.deadAssets.slice(0, PLAIN_UNREAD_CAP)
    lines.push(
      ...renderPlainTable(
        ['Path', 'Kind', 'Est tok'],
        shown.map((a) => [a.path, a.kind, `~${formatNum(a.lazyTokens)}`]),
        ['left', 'left', 'right'],
      ),
    )
    if (r.deadAssets.length > shown.length) {
      lines.push(`  … and ${r.deadAssets.length - shown.length} more`)
    }
  }

  // Slow tool calls (>= 10s)
  if (r.slowToolCalls.length > 0) {
    lines.push('', 'Slow tool calls (>= 10s)')
    lines.push(
      ...renderPlainTable(
        ['Dur', 'Tool', 'Detail', 'Session', 'Status'],
        r.slowToolCalls.map((c) => [
          formatSlowDuration(c.durationMs),
          c.tool,
          c.label !== c.tool ? clipText(c.label, 48) : '—',
          c.sessionId.slice(0, 12),
          c.ok === false ? 'failed' : 'ok',
        ]),
        ['right', 'left', 'left', 'left', 'left'],
      ),
    )
  }

  // Most re-edited thrash files
  if (r.thrashFiles.length > 0) {
    lines.push('', 'Most re-edited files (thrash)')
    lines.push(
      ...renderPlainTable(
        ['Path', 'Max/session', 'Total edits', 'Sessions'],
        r.thrashFiles.map((f) => [
          f.path,
          formatNum(f.maxEditsInSession),
          formatNum(f.totalEdits),
          formatNum(f.sessionsWithThrash),
        ]),
        ['left', 'right', 'right', 'right'],
      ),
    )
  }

  // Outlier sessions
  if (r.outliers.length > 0) {
    lines.push('', 'Outlier sessions (convert with `reeval sessions to-eval <session-id>`)')
    for (const o of r.outliers) {
      lines.push(`  ${o.sessionId}  [${o.harness}]  ${o.reasons.join('; ')}`)
    }
  }

  // Optional spec evaluation
  if (r.spec) {
    const sp = r.spec
    lines.push(
      '',
      `Spec evaluation: ${sp.specName}`,
      `  Wrong validation: ${sp.wrongValidationCount}/${sp.sessionsEvaluated} (${sp.wrongValidationPct}%)  |  Commission: ${sp.commissionErrorCount}  |  Omission: ${sp.omissionErrorCount}/${sp.omissionEligibleCount} eligible`,
    )
    for (const [harness, h] of Object.entries(sp.byHarness)) {
      lines.push(
        `  ${harness.padEnd(13)} ${plural(h.sessions, 'session')}  wrong-val ${h.wrongValidationPct}% (comm ${h.commissionErrors}, omit ${h.omissionErrors})  median bundle read ~${formatNum(h.medianBundleTokensRead)} tok`,
      )
    }
    for (const [slice, sl] of Object.entries(sp.bySlice)) {
      lines.push(
        `  slice:${slice.padEnd(14)} ${plural(sl.sessions, 'session')}  wrong-val ${sl.wrongValidationPct}% (comm ${sl.commissionErrors}, omit ${sl.omissionErrors})`,
      )
    }
    if (sp.remarks.length > 0) {
      lines.push('  Remarks:')
      for (const remark of sp.remarks) {
        lines.push(`    - ${remark}`)
      }
    }
  }

  // Verbose per-session details & timelines
  if (verbose && r.sessions.length > 0) {
    lines.push('', `Sessions (${r.sessions.length})`)
    for (const s of r.sessions) {
      const meta: string[] = [
        s.harness,
        s.model || 'unknown-model',
        s.gitBranch || '(no branch)',
        formatClockHHMM(s.startedAt),
        s.durationMs !== null ? formatDuration(s.durationMs) : 'active',
        `${s.turns}t`,
        `${plural(s.toolCalls, 'tool')}${s.toolErrors > 0 ? ` (${s.toolErrors} err)` : ''}`,
        `eager ~${formatNum(s.eagerTokens)}`,
        `lazy ~${formatNum(s.lazyTokensRead)}`,
      ]
      if (s.subagents > 0) {
        meta.push(
          `${plural(s.subagents, 'subagent')}${s.subagentUsage === 'missing' ? ' (usage not reported)' : ''}`,
        )
      }
      if (s.costUsd !== null) meta.push(`$${s.costUsd.toFixed(3)}`)

      lines.push('', `  ${s.title}  [${s.sessionId.slice(0, 12)}]`)
      lines.push(`  ${meta.join(' · ')}`)
      if (s.worktreePath) {
        lines.push(`  Worktree: ${s.worktreePath}`)
      }

      if (s.agents && s.agents.length > 0) {
        lines.push('  Subagents:')
        for (const a of s.agents) {
          lines.push(`    ${'  '.repeat(Math.max(0, a.depth - 1))}${formatAgentLine(a)}`)
        }
      }

      if (s.context && s.context.length > 0) {
        lines.push('  Context:')
        for (const c of s.context) {
          const icon = c.status === 'unread' ? '○' : '✓'
          const tag =
            c.status === 'eager'
              ? `eager, ~${formatNum(c.estTokens)} tok`
              : c.status === 'read'
                ? `read ${c.reads}x${c.estTokens > 0 ? `, ~${formatNum(c.estTokens)} tok` : ''}`
                : `unread, ~${formatNum(c.estTokens)} tok`
          lines.push(`    ${icon} ${c.path}  (${tag})`)
        }
      }

      if (s.skills && s.skills.length > 0) {
        lines.push('  Skills:')
        for (const sk of s.skills) {
          const icon = sk.status === 'read' ? '✓' : '○'
          const tag =
            sk.status === 'read'
              ? `read ${sk.reads}x${sk.estTokens > 0 ? `, ~${formatNum(sk.estTokens)} tok` : ''}`
              : `unread, ~${formatNum(sk.estTokens)} tok`
          lines.push(`    ${icon} ${sk.name}  (${tag})`)
        }
      }

      if (s.events && s.events.length > 0) {
        const timeline = buildVerboseTimelineItems(s.events)
        if (timeline.length > 0) {
          lines.push('  Timeline:')
          let maxToolLen = 5
          for (const item of timeline) {
            if (item.kind === 'event' && item.tool.length > maxToolLen) {
              maxToolLen = item.tool.length
            }
          }
          maxToolLen = Math.min(maxToolLen, 16)
          for (const item of timeline) {
            if (item.kind === 'turn') {
              const suffix = item.label ? ` · ${item.label}` : ''
              lines.push(`    ─── Turn ${item.turnNum} · ${item.ts}${suffix} ───`)
            } else {
              const icon = item.status === 'err' ? '✗' : item.status === 'ok' ? '✓' : '·'
              const toolCol = item.tool.padEnd(maxToolLen)
              const durSuffix = item.duration ? `  ${item.duration}` : ''
              const targetPart = item.target ? `  ${item.target}` : ''
              lines.push(`    ${item.ts}  ${icon}  ${toolCol}${targetPart}${durSuffix}`)
            }
          }
        }
      }
    }
  }

  return redactSecrets(lines.join('\n'))
}

export function formatSessionsMarkdown(r: SessionsReport, options?: { verbose?: boolean }): string {
  const verbose = Boolean(options?.verbose)
  const lines: string[] = []
  const scope = [
    r.since ? `since ${r.since}` : null,
    r.harnessFilter ? `harness=${r.harnessFilter}` : null,
  ]
    .filter(Boolean)
    .join(', ')
  lines.push(`# reeval sessions${scope ? ` (${scope})` : ''}`)
  lines.push('', `Repo: \`${r.repoRoot}\``)

  if (r.totalSessions === 0) {
    lines.push(
      '',
      'No sessions recorded yet. Run `reeval sessions init` to install fail-open Claude Code and Cursor hooks.',
    )
    return lines.join('\n')
  }

  const cc = r.harnessSplit['claude-code']
  const cur = r.harnessSplit.cursor
  lines.push(
    '',
    '## Overview',
    '',
    `- **Sessions:** ${r.totalSessions} (claude-code: ${cc.count} [${cc.pct}%], cursor: ${cur.count} [${cur.pct}%])`,
    `- **Median turns:** ${r.medianTurns}${r.medianDurationMs !== null ? ` · **Median active duration:** ${formatDuration(r.medianDurationMs)}` : ''}`,
    `- **Tool calls:** ${formatNum(r.totalToolCalls)} (${plural(r.totalToolErrors, 'error')}, ${r.toolErrorRatePct}%)${r.totalCostUsd !== null ? ` · **Cost:** $${r.totalCostUsd.toFixed(3)}` : ''}`,
    ...r.warnings.map((w) => `- **Warning:** ${w}`),
  )
  if (r.models.length > 0) {
    lines.push(`- **Models:** ${r.models.map((m) => `\`${m.model}\` (${m.sessions})`).join(', ')}`)
  }

  if (r.toolBreakdown.length > 0) {
    lines.push('', '## Tool breakdown', '')
    lines.push(
      ...renderMarkdownTable(
        ['Tool', 'Calls', 'Errors', 'Avg dur', 'Max dur'],
        r.toolBreakdown.map((t) => [
          `\`${t.tool}\``,
          formatNum(t.calls),
          formatNum(t.errors),
          formatShortDuration(t.avgDurationMs),
          formatShortDuration(t.maxDurationMs),
        ]),
        ['left', 'right', 'right', 'right', 'right'],
      ),
    )
  }

  if (r.topShellPrograms.length > 0) {
    lines.push('', '## Shell commands', '')
    lines.push(
      ...renderMarkdownTable(
        ['Program', 'Calls', 'Errors', 'Fail %', 'Max dur'],
        r.topShellPrograms.map((p) => [
          `\`${p.program}\``,
          formatNum(p.calls),
          formatNum(p.errors),
          `${p.failureRatePct}%`,
          formatShortDuration(p.maxDurationMs),
        ]),
        ['left', 'right', 'right', 'right', 'right'],
      ),
    )
  }

  const eagerParts = [
    r.contextTokens.medianEagerClaude !== null
      ? `claude-code ~${formatNum(r.contextTokens.medianEagerClaude)} tok`
      : null,
    r.contextTokens.medianEagerCursor !== null
      ? `cursor ~${formatNum(r.contextTokens.medianEagerCursor)} tok`
      : null,
  ].filter(Boolean)
  lines.push(
    '',
    '## Context tokens (eager vs lazy)',
    '',
    `- **Eager at start:** ${eagerParts.join(' · ') || '0 tok'}`,
    `- **Lazy available:** ~${formatNum(r.contextTokens.latestLazyAvailable)} tok · **Lazy read:** median ~${formatNum(r.contextTokens.medianLazyRead)} tok (max ~${formatNum(r.contextTokens.maxLazyRead)} tok)`,
    `- **Bundle hashes:** ${r.contextTokens.distinctBundleHashes} distinct · **Mid-session edits:** ${r.contextTokens.midSessionBundleEdits}`,
  )

  if (r.topReadDocs.length > 0) {
    lines.push('', '## Files & docs read', '')
    lines.push(
      ...renderMarkdownTable(
        ['Path', 'Kind', 'Reads', 'Sessions', 'Est tok'],
        r.topReadDocs.map((d) => [
          `\`${d.path}\``,
          d.kind,
          formatNum(d.reads),
          `${d.sessions}/${r.totalSessions} (${d.sessionPct}%)`,
          d.estTokensTotal > 0 ? `~${formatNum(d.estTokensTotal)}` : '—',
        ]),
        ['left', 'left', 'right', 'right', 'right'],
      ),
    )
  }

  if (r.deadAssets.length > 0) {
    lines.push(
      '',
      `## Unread context files (0 reads across ${plural(r.totalSessions, 'session')})`,
      '',
    )
    const shown = verbose ? r.deadAssets : r.deadAssets.slice(0, PLAIN_UNREAD_CAP)
    lines.push(
      ...renderMarkdownTable(
        ['Path', 'Kind', 'Est tok'],
        shown.map((a) => [`\`${a.path}\``, a.kind, `~${formatNum(a.lazyTokens)}`]),
        ['left', 'left', 'right'],
      ),
    )
    if (r.deadAssets.length > shown.length) {
      lines.push('', `_… and ${r.deadAssets.length - shown.length} more_`)
    }
  }

  if (r.slowToolCalls.length > 0) {
    lines.push('', '## Slow tool calls (>= 10s)', '')
    lines.push(
      ...renderMarkdownTable(
        ['Dur', 'Tool', 'Detail', 'Session', 'Status'],
        r.slowToolCalls.map((c) => [
          formatSlowDuration(c.durationMs),
          `\`${c.tool}\``,
          c.label !== c.tool ? `\`${clipText(c.label, 48)}\`` : '—',
          `\`${c.sessionId.slice(0, 12)}\``,
          c.ok === false ? 'failed' : 'ok',
        ]),
        ['right', 'left', 'left', 'left', 'left'],
      ),
    )
  }

  if (r.thrashFiles.length > 0) {
    lines.push('', '## Most re-edited files (thrash)', '')
    lines.push(
      ...renderMarkdownTable(
        ['Path', 'Max/session', 'Total edits', 'Sessions'],
        r.thrashFiles.map((f) => [
          `\`${f.path}\``,
          formatNum(f.maxEditsInSession),
          formatNum(f.totalEdits),
          formatNum(f.sessionsWithThrash),
        ]),
        ['left', 'right', 'right', 'right'],
      ),
    )
  }

  if (r.outliers.length > 0) {
    lines.push('', '## Outlier sessions', '')
    for (const o of r.outliers) {
      lines.push(`- \`${o.sessionId}\` (${o.harness}): ${o.reasons.join('; ')}`)
    }
  }

  if (r.spec) {
    const sp = r.spec
    lines.push(
      '',
      `## Spec evaluation: ${sp.specName}`,
      '',
      `- **Wrong validation:** ${sp.wrongValidationCount}/${sp.sessionsEvaluated} (${sp.wrongValidationPct}%) · **Commission:** ${sp.commissionErrorCount} · **Omission:** ${sp.omissionErrorCount}/${sp.omissionEligibleCount} eligible`,
    )
    for (const [harness, h] of Object.entries(sp.byHarness)) {
      lines.push(
        `- **${harness}:** ${plural(h.sessions, 'session')}, wrong-val ${h.wrongValidationPct}% (comm ${h.commissionErrors}, omit ${h.omissionErrors}), median bundle read ~${formatNum(h.medianBundleTokensRead)} tok`,
      )
    }
    for (const [slice, sl] of Object.entries(sp.bySlice)) {
      lines.push(
        `- **slice:${slice}:** ${plural(sl.sessions, 'session')}, wrong-val ${sl.wrongValidationPct}% (comm ${sl.commissionErrors}, omit ${sl.omissionErrors})`,
      )
    }
    for (const remark of sp.remarks) {
      lines.push(`- ${remark}`)
    }
  }

  if (verbose && r.sessions.length > 0) {
    lines.push('', `## Sessions (${r.sessions.length})`)
    for (const s of r.sessions) {
      const meta: string[] = [
        s.harness,
        s.model || 'unknown-model',
        s.gitBranch || '(no branch)',
        formatClockHHMM(s.startedAt),
        s.durationMs !== null ? formatDuration(s.durationMs) : 'active',
        `${s.turns}t`,
        `${plural(s.toolCalls, 'tool')}${s.toolErrors > 0 ? ` (${s.toolErrors} err)` : ''}`,
        `eager ~${formatNum(s.eagerTokens)}`,
        `lazy ~${formatNum(s.lazyTokensRead)}`,
      ]
      if (s.subagents > 0) {
        meta.push(
          `${plural(s.subagents, 'subagent')}${s.subagentUsage === 'missing' ? ' (usage not reported)' : ''}`,
        )
      }
      if (s.costUsd !== null) meta.push(`$${s.costUsd.toFixed(3)}`)

      lines.push('', `### ${s.title} (\`${s.sessionId.slice(0, 12)}\`)`, '', meta.join(' · '))
      if (s.worktreePath) {
        lines.push('', `Worktree: \`${s.worktreePath}\``)
      }

      if (s.agents && s.agents.length > 0) {
        lines.push('', '**Subagents:**', '')
        for (const a of s.agents) {
          lines.push(`${'  '.repeat(Math.max(0, a.depth - 1))}- ${formatAgentLine(a)}`)
        }
      }

      if (s.context && s.context.length > 0) {
        lines.push('', '**Context:**', '')
        for (const c of s.context) {
          const box = c.status === 'unread' ? '[ ]' : '[x]'
          const tag =
            c.status === 'eager'
              ? `eager, ~${formatNum(c.estTokens)} tok`
              : c.status === 'read'
                ? `read ${c.reads}x${c.estTokens > 0 ? `, ~${formatNum(c.estTokens)} tok` : ''}`
                : `unread, ~${formatNum(c.estTokens)} tok`
          lines.push(`- ${box} \`${c.path}\` (${tag})`)
        }
      }

      if (s.skills && s.skills.length > 0) {
        lines.push('', '**Skills:**', '')
        for (const sk of s.skills) {
          const box = sk.status === 'read' ? '[x]' : '[ ]'
          const tag =
            sk.status === 'read'
              ? `read ${sk.reads}x${sk.estTokens > 0 ? `, ~${formatNum(sk.estTokens)} tok` : ''}`
              : `unread, ~${formatNum(sk.estTokens)} tok`
          lines.push(`- ${box} \`${sk.name}\` (${tag})`)
        }
      }

      if (s.events && s.events.length > 0) {
        const timeline = buildVerboseTimelineItems(s.events)
        if (timeline.length > 0) {
          lines.push('', '**Timeline:**', '')
          lines.push(
            ...renderMarkdownTable(
              ['Time', 'Status', 'Tool', 'Detail', 'Dur'],
              timeline.map((item) =>
                item.kind === 'turn'
                  ? [item.ts, '—', `**Turn ${item.turnNum}**`, item.label ?? '', '']
                  : [
                      item.ts,
                      item.status === 'err' ? '✗' : item.status === 'ok' ? '✓' : '·',
                      `\`${item.tool}\``,
                      item.target,
                      item.duration,
                    ],
              ),
              ['left', 'left', 'left', 'left', 'right'],
            ),
          )
        }
      }
    }
  }

  return redactSecrets(lines.join('\n'))
}
