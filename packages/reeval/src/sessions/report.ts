// `reeval sessions report`: zero-config insights from local metadata-only sessions,
// plus optional spec evaluation when `.reeval/specs.json` or `--spec` is configured.
import { existsSync } from 'node:fs'
import { formatDuration } from '../text.ts'
import {
  listEventsForSessions,
  listSessions,
  openSessionsDb,
  readLatestSnapshotHash,
  readSnapshotFiles,
} from './db.ts'
import { resolveRepoRoot, sessionsDbPath } from './paths.ts'
import { snapshotContext } from './snapshot.ts'
import { evaluateSpec, loadRepoSpecs, resolveSpec, type SpecEvaluationSummary } from './spec.ts'
import type { ContextFileSnapshot, SessionHarness, SessionRecord } from './types.ts'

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

export type FailingCommandStat = {
  program: string
  failures: number
  total: number
  failureRatePct: number
  sampleCommand: string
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
  spec: SpecEvaluationSummary | null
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

function formatNum(n: number): string {
  return n.toLocaleString('en-US')
}

export function buildSessionsReport(options: {
  cwd: string
  dbPath?: string
  sinceIso?: string
  sinceLabel?: string
  harness?: SessionHarness
  specRef?: string
}): SessionsReport {
  const repoRoot = resolveRepoRoot(options.cwd)
  const dbPath = options.dbPath ?? sessionsDbPath(repoRoot)
  const spec = resolveSpec(repoRoot, options.specRef)

  if (!existsSync(dbPath)) {
    return emptyReport(
      repoRoot,
      options.sinceLabel ?? null,
      options.harness ?? null,
      spec?.name ?? null,
    )
  }

  const db = openSessionsDb(repoRoot, dbPath)
  try {
    const sessions = listSessions(db, repoRoot, {
      ...(options.sinceIso ? { sinceIso: options.sinceIso } : {}),
      ...(options.harness ? { harness: options.harness } : {}),
    })
    const eventsBySession = listEventsForSessions(
      db,
      sessions.map((s) => s.sessionId),
    )

    // Latest context snapshot (from DB, falling back to live disk snapshot if DB has none).
    const latestHash = readLatestSnapshotHash(db, repoRoot)
    const snapshotFiles: ContextFileSnapshot[] = latestHash
      ? readSnapshotFiles(db, repoRoot, latestHash)
      : snapshotContext(repoRoot, spec ? [spec] : loadRepoSpecs(repoRoot)).files
    const fileKindByPath = new Map(snapshotFiles.map((f) => [f.path, f.kind]))

    const totalSessions = sessions.length
    const claudeCount = sessions.filter((s) => s.harness === 'claude-code').length
    const cursorCount = sessions.filter((s) => s.harness === 'cursor').length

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

    // Context tokens summary.
    const claudeEager = sessions
      .filter((s) => s.harness === 'claude-code')
      .map((s) => s.eagerTokens)
    const cursorEager = sessions.filter((s) => s.harness === 'cursor').map((s) => s.eagerTokens)
    const lazyReads = sessions.map((s) => s.lazyTokensRead)
    const latestLazyAvailable =
      sessions[0]?.lazyTokensAvailable ?? snapshotFiles.reduce((acc, f) => acc + f.lazyTokens, 0)
    const distinctHashes = new Set(
      sessions.map((s) => s.bundleHashStart).filter((h): h is string => !!h),
    )
    const midSessionBundleEdits = sessions.filter((s) => s.bundleModified).length

    // Top-read docs/skills and dead assets (0 reads).
    const docStats = new Map<
      string,
      { reads: number; sessions: Set<string>; estTokensTotal: number; kind: ReadDocStat['kind'] }
    >()
    const readPaths = new Set<string>()
    const loadedSkills = new Set<string>()

    // Failing shell commands.
    const cmdStats = new Map<string, { failures: number; total: number; sampleCommand: string }>()

    // Thrash files (edited >1 time in a single session).
    const thrashMap = new Map<
      string,
      { sessionsWithThrash: number; maxEditsInSession: number; totalEdits: number }
    >()

    for (const s of sessions) {
      const events = eventsBySession.get(s.sessionId) ?? []
      const sessionEdits = new Map<string, number>()

      for (const e of events) {
        if (e.type === 'file_read' && e.path) {
          const isContextAsset = fileKindByPath.has(e.path) || e.isLazyDoc || !!e.skillName
          readPaths.add(e.path)
          if (e.skillName) loadedSkills.add(e.skillName)
          if (isContextAsset && e.loadReason !== 'frontmatter_always_apply') {
            const entry = docStats.get(e.path) ?? {
              reads: 0,
              sessions: new Set<string>(),
              estTokensTotal: 0,
              kind: fileKindByPath.get(e.path) ?? 'other',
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
          const prog = e.program || '(shell)'
          const entry = cmdStats.get(prog) ?? {
            failures: 0,
            total: 0,
            sampleCommand: e.command ?? prog,
          }
          entry.total++
          const failed =
            e.ok === false || (e.exitCode !== undefined && e.exitCode !== null && e.exitCode !== 0)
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
    }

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
      .filter((f) => f.kind === 'rules' || f.kind === 'skill' || f.kind === 'spec_doc')
      .filter((f) => {
        if (readPaths.has(f.path)) return false
        if (f.skillName && loadedSkills.has(f.skillName)) return false
        // Rules files eagerly loaded by an active harness in this window are not unread.
        if (
          f.kind === 'rules' &&
          ((f.eagerTokensClaude > 0 && claudeCount > 0) ||
            (f.eagerTokensCursor > 0 && cursorCount > 0))
        ) {
          return false
        }
        return true
      })
      .map((f) => ({
        path: f.path,
        kind: f.kind,
        eagerTokensClaude: f.eagerTokensClaude,
        eagerTokensCursor: f.eagerTokensCursor,
        lazyTokens: f.lazyTokens,
      }))
      .sort(
        (a, b) =>
          b.lazyTokens +
            Math.max(b.eagerTokensClaude, b.eagerTokensCursor) -
            (a.lazyTokens + Math.max(a.eagerTokensClaude, a.eagerTokensCursor)) ||
          a.path.localeCompare(b.path),
      )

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

export function formatSessionsReport(r: SessionsReport): string {
  const lines: string[] = []
  const scope = [
    r.since ? `since ${r.since}` : null,
    r.harnessFilter ? `harness=${r.harnessFilter}` : null,
  ]
    .filter(Boolean)
    .join(', ')
  lines.push(`reeval sessions report${scope ? ` (${scope})` : ''}`)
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
    `  Median turns:   ${r.medianTurns}${r.medianDurationMs !== null ? `  |  Median duration: ${formatDuration(r.medianDurationMs)}` : ''}`,
    `  Tool calls:     ${formatNum(r.totalToolCalls)}  (${r.totalToolErrors} errors, ${r.toolErrorRatePct}%)${r.totalCostUsd !== null ? `  |  Cost: $${r.totalCostUsd.toFixed(3)}` : ''}`,
  )
  if (r.models.length > 0) {
    const modelLine = r.models.map((m) => `${m.model} (${m.sessions})`).join(', ')
    lines.push(`  Models:         ${modelLine}`)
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

  // Top-read docs & skills
  if (r.topReadDocs.length > 0) {
    lines.push('', 'Top-read docs & skills')
    for (const d of r.topReadDocs) {
      lines.push(
        `  ${d.path.padEnd(44)} ${String(d.reads).padStart(3)} reads  ${String(d.sessions).padStart(2)}/${r.totalSessions} sessions (${d.sessionPct}%)  ~${formatNum(d.estTokensTotal)} tok`,
      )
    }
  }

  // Dead rules & skills (0 reads)
  if (r.deadAssets.length > 0) {
    lines.push('', `Dead rules & skills (0 reads across ${r.totalSessions} sessions)`)
    for (const a of r.deadAssets.slice(0, 10)) {
      const tok = a.lazyTokens + Math.max(a.eagerTokensClaude, a.eagerTokensCursor)
      lines.push(`  ${a.path.padEnd(44)} [${a.kind}]  ~${formatNum(tok)} tok`)
    }
    if (r.deadAssets.length > 10) {
      lines.push(`  … and ${r.deadAssets.length - 10} more`)
    }
  }

  // Top failing shell commands
  if (r.topFailingCommands.length > 0) {
    lines.push('', 'Top failing shell commands')
    for (const c of r.topFailingCommands) {
      lines.push(`  ${c.program.padEnd(28)} ${c.failures}/${c.total} failed (${c.failureRatePct}%)`)
    }
  }

  // Most re-edited thrash files
  if (r.thrashFiles.length > 0) {
    lines.push('', 'Most re-edited files (thrash)')
    for (const f of r.thrashFiles) {
      lines.push(
        `  ${f.path.padEnd(44)} max ${f.maxEditsInSession} edits/session (${f.totalEdits} total across ${f.sessionsWithThrash} session${f.sessionsWithThrash === 1 ? '' : 's'})`,
      )
    }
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
        `  ${harness.padEnd(13)} ${h.sessions} sessions  wrong-val ${h.wrongValidationPct}% (comm ${h.commissionErrors}, omit ${h.omissionErrors})  median bundle read ~${formatNum(h.medianBundleTokensRead)} tok`,
      )
    }
    for (const [slice, sl] of Object.entries(sp.bySlice)) {
      lines.push(
        `  slice:${slice.padEnd(14)} ${sl.sessions} sessions  wrong-val ${sl.wrongValidationPct}% (comm ${sl.commissionErrors}, omit ${sl.omissionErrors})`,
      )
    }
    if (sp.remarks.length > 0) {
      lines.push('  Remarks:')
      for (const remark of sp.remarks) {
        lines.push(`    - ${remark}`)
      }
    }
  }

  return lines.join('\n')
}
