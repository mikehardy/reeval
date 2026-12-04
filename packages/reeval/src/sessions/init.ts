// `reeval sessions init` & `uninstall`: installs or removes idempotent, fail-open project-level
// hooks for Claude Code (`.claude/settings.local.json`) and Cursor (`.cursor/hooks.json`).
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { UsageError } from '../errors.ts'
import { resolveWorktreeRoot } from './paths.ts'
import { isSessionHarness, SESSION_HARNESSES, type SessionHarness } from './types.ts'

export const CLAUDE_CODE_EVENTS = [
  'SessionStart',
  'UserPromptSubmit',
  'InstructionsLoaded',
  'Stop',
  'SubagentStop',
  'SessionEnd',
] as const

export const CURSOR_EVENTS = [
  'sessionStart',
  'beforeSubmitPrompt',
  'postToolUse',
  'postToolUseFailure',
  'afterFileEdit',
  'preCompact',
  'subagentStart',
  'subagentStop',
  'stop',
  'sessionEnd',
] as const

const HOOK_MARKER = 'sessions _hook '

/**
 * Builds the fail-open shell hook command. It tries `./node_modules/.bin/reeval`, then the main
 * checkout's (a fresh linked worktree usually has no `node_modules`, and `git` is only started
 * then), then `reeval` on `PATH`. It silences any output and exits 0 even if none is installed or
 * the hook errors.
 */
export function buildHookCommand(harness: SessionHarness, event: string): string {
  const args = `sessions _hook ${harness} ${event}`
  const local = './node_modules/.bin/reeval'
  const main =
    '"$(git rev-parse --path-format=absolute --git-common-dir 2>/dev/null)/../node_modules/.bin/reeval"'
  return `sh -c 'r=${local}; [ -x "$r" ] || r=${main}; [ -x "$r" ] || r="$(command -v reeval)"; [ -n "$r" ] && "$r" ${args} >/dev/null 2>&1; exit 0'`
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
  /** The `.worktreeinclude` entry that copies Claude Code's hooks into new worktrees, when Claude Code was picked. */
  worktreeInclude: { path: string; status: 'created' | 'updated' | 'unchanged' } | null
  /** Why a hook file won't reach new git worktrees, and what to do about it. */
  notes: string[]
}

const CLAUDE_SETTINGS = '.claude/settings.local.json'
const CURSOR_HOOKS = '.cursor/hooks.json'
const WORKTREE_INCLUDE = '.worktreeinclude'

/**
 * Adds Claude Code's settings file to `.worktreeinclude`, which Claude Code reads when it creates
 * a worktree (`claude --worktree`, the desktop app) to copy gitignored files into it. Without it
 * a new worktree has no hooks and its sessions are never recorded.
 */
function ensureWorktreeInclude(
  root: string,
  dryRun: boolean,
): NonNullable<SessionsInitResult['worktreeInclude']> {
  const absPath = join(root, WORKTREE_INCLUDE)
  const existed = existsSync(absPath)
  const text = existed ? readFileSync(absPath, 'utf8') : ''
  const covered = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .some((line) =>
      [CLAUDE_SETTINGS, `/${CLAUDE_SETTINGS}`, `**/${CLAUDE_SETTINGS}`].includes(line),
    )
  if (covered) return { path: WORKTREE_INCLUDE, status: 'unchanged' }
  if (!dryRun) {
    const prefix = text && !text.endsWith('\n') ? '\n' : ''
    writeFileSync(absPath, `${text}${prefix}${CLAUDE_SETTINGS}\n`, 'utf8')
  }
  return { path: WORKTREE_INCLUDE, status: existed ? 'updated' : 'created' }
}

/** Runs `git` in `cwd` and returns its exit status, or null when `git` can't run there. */
function gitStatus(cwd: string, args: string[]): number | null {
  try {
    execFileSync('git', args, { cwd, stdio: 'ignore', timeout: 1500 })
    return 0
  } catch (error) {
    const status = (error as { status?: unknown }).status
    return typeof status === 'number' && status !== 128 ? status : null
  }
}

/**
 * Explains when a hook file won't be in a new git worktree. `.worktreeinclude` only copies
 * gitignored files, so Claude Code's settings must be ignored; Cursor's hooks reach a worktree
 * only once they are committed. Outside git there are no worktrees and no notes.
 */
function worktreeNotes(root: string, harnesses: readonly SessionHarness[]): string[] {
  const notes: string[] = []
  if (
    harnesses.includes('claude-code') &&
    gitStatus(root, ['check-ignore', '-q', CLAUDE_SETTINGS]) === 1
  ) {
    notes.push(
      `${CLAUDE_SETTINGS} is not gitignored, so ${WORKTREE_INCLUDE} won't copy it into new worktrees. Ignore it to record sessions there.`,
    )
  }
  if (
    harnesses.includes('cursor') &&
    gitStatus(root, ['ls-files', '--error-unmatch', CURSOR_HOOKS]) === 1
  ) {
    notes.push(`Commit ${CURSOR_HOOKS} so new git worktrees get the hooks.`)
  }
  return notes
}

export function initSessionHooks(options: {
  cwd: string
  harnesses?: readonly SessionHarness[]
  dryRun?: boolean
}): SessionsInitResult {
  const repoRoot = resolveWorktreeRoot(options.cwd)
  const harnesses: readonly SessionHarness[] = options.harnesses?.length
    ? options.harnesses
    : ['claude-code', 'cursor']
  const dryRun = !!options.dryRun
  const files: InitHookFileResult[] = []

  for (const harness of harnesses) {
    const relPath = harness === 'claude-code' ? CLAUDE_SETTINGS : CURSOR_HOOKS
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

  const worktreeInclude = harnesses.includes('claude-code')
    ? ensureWorktreeInclude(repoRoot, dryRun)
    : null
  return { repoRoot, dryRun, files, worktreeInclude, notes: worktreeNotes(repoRoot, harnesses) }
}

const HARNESS_LABELS: Record<SessionHarness, { label: string; hint: string }> = {
  'claude-code': { label: 'Claude Code', hint: '.claude/settings.local.json' },
  cursor: { label: 'Cursor', hint: '.cursor/hooks.json' },
}

const commandOnPath = (cmd: string): boolean => {
  try {
    execFileSync(process.platform === 'win32' ? 'where' : 'which', [cmd], {
      stdio: 'ignore',
      timeout: 500,
    })
    return true
  } catch {
    return false
  }
}

/** Detects which supported harnesses look active in `repoRoot` or on `PATH` to pre-check them. */
export function detectSessionAgents(repoRoot: string): SessionHarness[] {
  const detected: SessionHarness[] = []
  if (
    existsSync(join(repoRoot, '.claude')) ||
    existsSync(join(repoRoot, 'CLAUDE.md')) ||
    commandOnPath('claude')
  ) {
    detected.push('claude-code')
  }
  if (
    existsSync(join(repoRoot, '.cursor')) ||
    existsSync(join(repoRoot, '.cursorrules')) ||
    existsSync(join(repoRoot, 'AGENTS.md')) ||
    commandOnPath('agent') ||
    commandOnPath('cursor')
  ) {
    detected.push('cursor')
  }
  return detected.length > 0 ? detected : [...SESSION_HARNESSES]
}

/**
 * Resolves explicit `-a`/`--agent` (repeatable or comma-separated), `--all`, and legacy
 * `--claude-code`/`--cursor` flags into a deduplicated harness list, or `null` when the user
 * gave no explicit selection (allowing an interactive TTY prompt or non-TTY default).
 */
export function parseAgentSelection(options: {
  agents?: readonly string[]
  all?: boolean
  claudeCode?: boolean
  cursor?: boolean
}): SessionHarness[] | null {
  const picked = new Set<SessionHarness>()

  if (options.all) {
    for (const h of SESSION_HARNESSES) picked.add(h)
  }
  if (options.claudeCode) picked.add('claude-code')
  if (options.cursor) picked.add('cursor')

  if (options.agents?.length) {
    for (const rawEntry of options.agents) {
      const parts = rawEntry
        .split(',')
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean)
      if (!parts.length) {
        throw new UsageError(`--agent requires a harness name: ${SESSION_HARNESSES.join(', ')}.`)
      }
      for (const name of parts) {
        if (name === 'all') {
          for (const h of SESSION_HARNESSES) picked.add(h)
          continue
        }
        if (!isSessionHarness(name)) {
          throw new UsageError(
            `Unknown agent "${name}" for --agent. Supported agents: ${SESSION_HARNESSES.join(', ')}.`,
          )
        }
        picked.add(name)
      }
    }
  }

  if (picked.size === 0) return null
  return SESSION_HARNESSES.filter((h) => picked.has(h))
}

/** Prompts interactively in a TTY using `@clack/prompts` multiselect; returns null if canceled. */
export async function promptSessionAgents(
  repoRoot: string,
  action: 'install' | 'remove' = 'install',
): Promise<SessionHarness[] | null> {
  const clack = await import('@clack/prompts')
  const initialValues = detectSessionAgents(repoRoot)
  const chosen = await clack.multiselect({
    message:
      action === 'install'
        ? 'Select coding agents to configure reeval sessions hooks for:'
        : 'Select coding agents to remove reeval sessions hooks from:',
    options: SESSION_HARNESSES.map((value) => ({
      value,
      label: HARNESS_LABELS[value].label,
      hint: HARNESS_LABELS[value].hint,
    })),
    initialValues,
    required: true,
  })
  if (clack.isCancel(chosen)) {
    clack.cancel('Canceled.')
    return null
  }
  return (chosen as SessionHarness[]).filter((h): h is SessionHarness => isSessionHarness(h))
}

/** Removes only reeval's hook entries from `.claude/settings.local.json`, preserving user hooks. */
export function removeClaudeSettings(existing: Record<string, unknown>): {
  next: Record<string, unknown>
  removed: number
} {
  if (!isObj(existing.hooks)) return { next: existing, removed: 0 }
  const hooks: Record<string, unknown> = { ...existing.hooks }
  let removed = 0
  for (const [event, value] of Object.entries(hooks)) {
    if (!Array.isArray(value)) continue
    const nextGroups: unknown[] = []
    for (const group of value) {
      if (!isObj(group) || !Array.isArray(group.hooks)) {
        nextGroups.push(group)
        continue
      }
      const kept = (group.hooks as unknown[]).filter((entry) => {
        if (isObj(entry) && isReevalHookCommand(entry.command, 'claude-code', event)) {
          removed++
          return false
        }
        return true
      })
      if (kept.length > 0) nextGroups.push({ ...group, hooks: kept })
    }
    if (nextGroups.length > 0) hooks[event] = nextGroups
    else delete hooks[event]
  }
  return { next: { ...existing, hooks }, removed }
}

/** Removes only reeval's hook entries from `.cursor/hooks.json`, preserving user hooks. */
export function removeCursorHooks(existing: Record<string, unknown>): {
  next: Record<string, unknown>
  removed: number
} {
  if (!isObj(existing.hooks)) return { next: existing, removed: 0 }
  const hooks: Record<string, unknown> = { ...existing.hooks }
  let removed = 0
  for (const [event, value] of Object.entries(hooks)) {
    if (!Array.isArray(value)) continue
    const kept = value.filter((entry) => {
      if (isObj(entry) && isReevalHookCommand(entry.command, 'cursor', event)) {
        removed++
        return false
      }
      return true
    })
    if (kept.length > 0) hooks[event] = kept
    else delete hooks[event]
  }
  return { next: { ...existing, hooks }, removed }
}

export type UninstallHookFileResult = {
  harness: SessionHarness
  path: string
  status: 'removed' | 'unchanged' | 'missing'
  eventsRemoved: number
}

export type SessionsUninstallResult = {
  repoRoot: string
  dryRun: boolean
  files: UninstallHookFileResult[]
}

export function uninstallSessionHooks(options: {
  cwd: string
  harnesses?: readonly SessionHarness[]
  dryRun?: boolean
}): SessionsUninstallResult {
  const repoRoot = resolveWorktreeRoot(options.cwd)
  const harnesses: readonly SessionHarness[] = options.harnesses?.length
    ? options.harnesses
    : ['claude-code', 'cursor']
  const dryRun = !!options.dryRun
  const files: UninstallHookFileResult[] = []

  for (const harness of harnesses) {
    const relPath = harness === 'claude-code' ? '.claude/settings.local.json' : '.cursor/hooks.json'
    const absPath = join(repoRoot, relPath)
    if (!existsSync(absPath)) {
      files.push({ harness, path: relPath, status: 'missing', eventsRemoved: 0 })
      continue
    }
    const existing = readJsonObject(absPath)
    const stripped =
      harness === 'claude-code' ? removeClaudeSettings(existing) : removeCursorHooks(existing)
    if (stripped.removed > 0 && !dryRun) {
      writeFileSync(absPath, `${JSON.stringify(stripped.next, null, 2)}\n`, 'utf8')
    }
    files.push({
      harness,
      path: relPath,
      status: stripped.removed > 0 ? 'removed' : 'unchanged',
      eventsRemoved: stripped.removed,
    })
  }

  return { repoRoot, dryRun, files }
}

export function formatUninstallOutput(result: SessionsUninstallResult): string {
  const lines: string[] = []
  const verb = result.dryRun ? 'Would remove' : 'Removed'
  lines.push(`${verb} reeval sessions hooks in ${result.repoRoot}:`)
  for (const f of result.files) {
    const detail =
      f.status === 'missing'
        ? 'file not present'
        : f.status === 'unchanged'
          ? 'no reeval hooks found'
          : `${f.eventsRemoved} removed`
    lines.push(`  ${f.harness.padEnd(13)} ${f.path} — ${detail}`)
  }
  return lines.join('\n')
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
  if (result.worktreeInclude) {
    const { path, status } = result.worktreeInclude
    const detail =
      status === 'unchanged'
        ? `already lists ${CLAUDE_SETTINGS}`
        : `${status} (copies hooks into new worktrees)`
    lines.push(`  ${''.padEnd(13)} ${path} — ${detail}`)
  }
  lines.push(
    '',
    "Hooks resolve ./node_modules/.bin/reeval, then the main checkout's, then reeval on PATH, and exit 0 silently if missing.",
    ...result.notes,
    'Run `reeval sessions` after a few Claude Code or Cursor sessions.',
  )
  return lines.join('\n')
}
