// `reeval sessions to-eval <session-id>`: scaffolds a deterministic `reeval` eval case skeleton
// from a recorded session's metadata (commit, touched files, observed validation commands).
// Never includes prompt text or file contents.
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { UsageError } from '../errors.ts'
import { findSessionByIdOrPrefix, listSessionEvents, openSessionsDb } from './db.ts'
import { drainPendingSpools } from './hook.ts'
import {
  isValidationCommand,
  resolveRepoRoot,
  resolveWorktreeRoot,
  sessionsDbPath,
  summarizeShellProgram,
} from './paths.ts'
import { classifySessionSlice, loadRepoSpecs } from './spec.ts'
import type { NormalizedEvent, SessionRecord } from './types.ts'

export type ToEvalResult = {
  sessionId: string
  outPath: string
  dryRun: boolean
  touchedFiles: string[]
  validationCommands: Array<{ label: string; command: string }>
  source: string
}

function safeSlug(id: string): string {
  const clean = id
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
  return (clean || 'session').slice(0, 32)
}

function escapeSingle(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")
}

/** Picks deduplicated validation commands from observed `shell_exec` events. */
function selectValidationCommands(
  events: readonly NormalizedEvent[],
): Array<{ label: string; command: string }> {
  const seen = new Set<string>()
  const picked: Array<{ label: string; command: string }> = []
  const allShell = events.filter((e) => e.type === 'shell_exec' && e.command)
  const validation = allShell.filter((e) => isValidationCommand(e.command as string))
  const source = validation.length > 0 ? validation : allShell.slice(0, 3)

  for (const e of source) {
    const cmd = (e.command as string).trim()
    if (!cmd || seen.has(cmd)) continue
    seen.add(cmd)
    const baseLabel = summarizeShellProgram(cmd) || e.program || `check-${picked.length + 1}`
    let label = baseLabel
    let n = 2
    while (picked.some((p) => p.label === label)) {
      label = `${baseLabel} (${n++})`
    }
    picked.push({ label, command: cmd })
    if (picked.length >= 6) break
  }
  return picked
}

/** Renders a deterministic, metadata-only `reeval` eval file skeleton for `session`. */
export function renderSessionEvalSource(
  session: SessionRecord,
  events: readonly NormalizedEvent[],
  slice?: string,
): {
  source: string
  touchedFiles: string[]
  validationCommands: Array<{ label: string; command: string }>
} {
  const touchedFiles = [
    ...new Set(events.filter((e) => e.type === 'file_edit' && e.path).map((e) => e.path as string)),
  ].sort((a, b) => a.localeCompare(b))
  const validationCommands = selectValidationCommands(events)

  const graderImports: string[] = []
  if (touchedFiles.length > 0) graderImports.push('hasFile')
  if (validationCommands.length > 0) graderImports.push('succeeded')

  const lines: string[] = [
    `// Scaffolded from reeval session ${session.sessionId}`,
    `// Harness: ${session.harness}${session.model ? ` (${session.model})` : ''}`,
    `// Repo commit: ${session.gitSha ?? 'unknown'}${session.gitBranch ? ` (${session.gitBranch})` : ''}`,
    ...(session.bundleHashStart ? [`// Bundle hash: ${session.bundleHashStart.slice(0, 12)}`] : []),
    ...(slice ? [`// Task slice: ${slice}`] : []),
    `import { defineEval } from 'reeval'`,
  ]
  if (graderImports.length > 0) {
    lines.push(`import { ${graderImports.join(', ')} } from 'reeval/graders'`)
  }

  lines.push('', 'export default defineEval({')
  lines.push(`  name: 'session-${safeSlug(session.sessionId)}',`)
  if (slice) {
    lines.push(`  tags: ['from-session', '${escapeSingle(slice)}'],`)
  } else {
    lines.push(`  tags: ['from-session'],`)
  }

  const graderEntries: string[] = [
    ...touchedFiles.slice(0, 10).map((f) => `hasFile('${escapeSingle(f)}')`),
    ...validationCommands.map((v) => `succeeded('${escapeSingle(v.label)}')`),
  ]
  if (graderEntries.length > 0) {
    lines.push('  graders: [')
    for (const g of graderEntries) lines.push(`    ${g},`)
    lines.push('  ],')
  }

  lines.push('  async task(c) {')
  if (session.gitSha) {
    lines.push(`    // Base commit recorded at session start: ${session.gitSha}`)
  }
  if (touchedFiles.length > 0) {
    lines.push(`    // Touched files: ${touchedFiles.join(', ')}`)
  }
  lines.push(
    "    await c.send('TODO: describe the developer task to reproduce from this session.')",
  )
  for (const v of validationCommands) {
    lines.push(
      `    await c.exec('${escapeSingle(v.command)}', { label: '${escapeSingle(v.label)}' })`,
    )
  }
  lines.push('  },', '})', '')

  return {
    source: lines.join('\n'),
    touchedFiles,
    validationCommands,
  }
}

export function generateSessionEval(options: {
  cwd: string
  sessionRef: string
  out?: string
  force?: boolean
  dryRun?: boolean
  dbPath?: string
}): ToEvalResult {
  const repoRoot = resolveRepoRoot(options.cwd)
  const worktreeRoot = resolveWorktreeRoot(options.cwd)
  const dbPath = options.dbPath ?? sessionsDbPath()
  drainPendingSpools(repoRoot, dbPath)
  if (!existsSync(dbPath)) {
    throw new UsageError(
      `No sessions database found at ${dbPath}. Run \`reeval sessions init\` and record a session first.`,
    )
  }

  const db = openSessionsDb(dbPath)
  try {
    const found = findSessionByIdOrPrefix(db, repoRoot, options.sessionRef)
    if ('error' in found) throw new UsageError(found.error)
    const { session } = found
    const events = listSessionEvents(db, session.sessionId)
    const specs = loadRepoSpecs(worktreeRoot)
    const edited = [
      ...new Set(
        events.filter((e) => e.type === 'file_edit' && e.path).map((e) => e.path as string),
      ),
    ]
    const slice = specs[0] ? classifySessionSlice(edited, specs[0]) : undefined
    const rendered = renderSessionEvalSource(session, events, slice)

    const outPath = options.out
      ? resolve(options.cwd, options.out)
      : join(worktreeRoot, 'evals', `session-${safeSlug(session.sessionId)}.eval.ts`)

    if (!options.dryRun) {
      if (existsSync(outPath) && !options.force) {
        throw new UsageError(
          `${outPath} already exists. Pass --force to overwrite or --out <file>.`,
        )
      }
      mkdirSync(dirname(outPath), { recursive: true })
      writeFileSync(outPath, rendered.source, 'utf8')
    }

    return {
      sessionId: session.sessionId,
      outPath,
      dryRun: !!options.dryRun,
      touchedFiles: rendered.touchedFiles,
      validationCommands: rendered.validationCommands,
      source: rendered.source,
    }
  } finally {
    db.close()
  }
}
