// `reeval sessions init`: installs idempotent, fail-open project-level hooks for Claude Code
// (`.claude/settings.local.json`) and Cursor (`.cursor/hooks.json`).
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { UsageError } from '../errors.ts'
import { resolveRepoRoot } from './paths.ts'
import type { SessionHarness } from './types.ts'

export const CLAUDE_CODE_EVENTS = [
  'SessionStart',
  'InstructionsLoaded',
  'Stop',
  'SessionEnd',
] as const

export const CURSOR_EVENTS = [
  'sessionStart',
  'beforeSubmitPrompt',
  'postToolUse',
  'postToolUseFailure',
  'afterFileEdit',
  'preCompact',
  'stop',
  'sessionEnd',
] as const

const HOOK_MARKER = 'sessions _hook '

/**
 * Builds the fail-open shell hook command: tries `./node_modules/.bin/reeval`, then `reeval` on
 * `PATH`, silences any output, and exits 0 even if neither is installed or the hook errors.
 */
export function buildHookCommand(harness: SessionHarness, event: string): string {
  const args = `sessions _hook ${harness} ${event}`
  return `sh -c 'if [ -x ./node_modules/.bin/reeval ]; then ./node_modules/.bin/reeval ${args} >/dev/null 2>&1; elif command -v reeval >/dev/null 2>&1; then reeval ${args} >/dev/null 2>&1; fi; exit 0'`
}

const isObj = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v)

const isReevalHookCommand = (cmd: unknown, harness: SessionHarness, event: string): boolean =>
  typeof cmd === 'string' &&
  (cmd.includes(`${HOOK_MARKER}${harness} ${event}`) || cmd.includes(`${HOOK_MARKER}${harness}`))

function readJsonObject(filePath: string): Record<string, unknown> {
  if (!existsSync(filePath)) return {}
  let raw: string
  try {
    raw = readFileSync(filePath, 'utf8')
  } catch (error) {
    throw new UsageError(
      `Could not read ${filePath}: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  if (!raw.trim()) return {}
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!isObj(parsed)) throw new Error('root must be a JSON object')
    return parsed
  } catch (error) {
    throw new UsageError(
      `${filePath} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
}

/** Merges reeval's Claude Code hooks into `.claude/settings.local.json`, preserving all user entries. */
export function mergeClaudeSettings(existing: Record<string, unknown>): {
  next: Record<string, unknown>
  added: number
  updated: number
  unchanged: number
} {
  const hooks = isObj(existing.hooks) ? { ...existing.hooks } : {}
  let added = 0
  let updated = 0
  let unchanged = 0

  for (const event of CLAUDE_CODE_EVENTS) {
    const command = buildHookCommand('claude-code', event)
    const groups = Array.isArray(hooks[event]) ? [...(hooks[event] as unknown[])] : []
    let found = false

    for (let gi = 0; gi < groups.length; gi++) {
      const group = groups[gi]
      if (!isObj(group) || !Array.isArray(group.hooks)) continue
      const inner = [...(group.hooks as unknown[])]
      for (let hi = 0; hi < inner.length; hi++) {
        const entry = inner[hi]
        if (!isObj(entry) || !isReevalHookCommand(entry.command, 'claude-code', event)) continue
        found = true
        if (entry.type === 'command' && entry.command === command) {
          unchanged++
        } else {
          inner[hi] = { ...entry, type: 'command', command }
          groups[gi] = { ...group, hooks: inner }
          updated++
        }
        break
      }
      if (found) break
    }

    if (!found) {
      groups.push({ hooks: [{ type: 'command', command }] })
      added++
    }
    hooks[event] = groups
  }

  return {
    next: { ...existing, hooks },
    added,
    updated,
    unchanged,
  }
}

/** Merges reeval's Cursor hooks into `.cursor/hooks.json`, preserving all user entries. */
export function mergeCursorHooks(existing: Record<string, unknown>): {
  next: Record<string, unknown>
  added: number
  updated: number
  unchanged: number
} {
  const version = typeof existing.version === 'number' ? existing.version : 1
  const hooks = isObj(existing.hooks) ? { ...existing.hooks } : {}
  let added = 0
  let updated = 0
  let unchanged = 0

  for (const event of CURSOR_EVENTS) {
    const command = buildHookCommand('cursor', event)
    const entries = Array.isArray(hooks[event]) ? [...(hooks[event] as unknown[])] : []
    let found = false

    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i]
      if (!isObj(entry) || !isReevalHookCommand(entry.command, 'cursor', event)) continue
      found = true
      if (entry.command === command) {
        unchanged++
      } else {
        entries[i] = { ...entry, command }
        updated++
      }
      break
    }

    if (!found) {
      entries.push({ command })
      added++
    }
    hooks[event] = entries
  }

  return {
    next: { ...existing, version, hooks },
    added,
    updated,
    unchanged,
  }
}

export type InitHookFileResult = {
  harness: SessionHarness
  path: string
  status: 'created' | 'updated' | 'unchanged'
  eventsAdded: number
  eventsUpdated: number
  eventsUnchanged: number
}

export type SessionsInitResult = {
  repoRoot: string
  dryRun: boolean
  files: InitHookFileResult[]
}

export function initSessionHooks(options: {
  cwd: string
  harnesses?: readonly SessionHarness[]
  dryRun?: boolean
}): SessionsInitResult {
  const repoRoot = resolveRepoRoot(options.cwd)
  const harnesses: readonly SessionHarness[] = options.harnesses?.length
    ? options.harnesses
    : ['claude-code', 'cursor']
  const dryRun = !!options.dryRun
  const files: InitHookFileResult[] = []

  for (const harness of harnesses) {
    const relPath = harness === 'claude-code' ? '.claude/settings.local.json' : '.cursor/hooks.json'
    const absPath = join(repoRoot, relPath)
    const existed = existsSync(absPath)
    const existing = readJsonObject(absPath)
    const merged =
      harness === 'claude-code' ? mergeClaudeSettings(existing) : mergeCursorHooks(existing)
    const changed = !existed || merged.added > 0 || merged.updated > 0
    const status: InitHookFileResult['status'] = !existed
      ? 'created'
      : changed
        ? 'updated'
        : 'unchanged'

    if (changed && !dryRun) {
      mkdirSync(dirname(absPath), { recursive: true })
      writeFileSync(absPath, `${JSON.stringify(merged.next, null, 2)}\n`, 'utf8')
    }

    files.push({
      harness,
      path: relPath,
      status,
      eventsAdded: merged.added,
      eventsUpdated: merged.updated,
      eventsUnchanged: merged.unchanged,
    })
  }

  return { repoRoot, dryRun, files }
}

export function formatInitOutput(result: SessionsInitResult): string {
  const lines: string[] = []
  const verb = result.dryRun ? 'Would write' : 'Configured'
  lines.push(`${verb} fail-open reeval sessions hooks in ${result.repoRoot}:`)
  for (const f of result.files) {
    const detail =
      f.status === 'unchanged'
        ? 'already configured (unchanged)'
        : `${f.status} (${f.eventsAdded} added, ${f.eventsUpdated} updated)`
    lines.push(`  ${f.harness.padEnd(13)} ${f.path} — ${detail}`)
  }
  lines.push(
    '',
    'Hooks resolve ./node_modules/.bin/reeval then reeval on PATH, and exit 0 silently if missing.',
    'Run `reeval sessions report` after a few Claude Code or Cursor sessions.',
  )
  return lines.join('\n')
}
