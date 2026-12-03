// Repo root resolution, fast git metadata reading, and metadata-safe path/command helpers.
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { redactSecrets } from '../redact.ts'
import { parseCommandLine } from '../shell-commands.ts'

const MAX_COMMAND_CHARS = 512
const MAX_TITLE_CHARS = 80

const toPosix = (p: string) => p.split(sep).join('/')

function safeRealpath(dir: string): string {
  try {
    return realpathSync(dir)
  } catch {
    return resolve(dir)
  }
}

/** Finds the enclosing `.git` directory/file, or returns `safeRealpath(startDir)` when outside git. */
export function resolveRepoRoot(startDir: string): string {
  let current = safeRealpath(startDir)
  for (;;) {
    if (existsSync(join(current, '.git'))) return current
    const parent = dirname(current)
    if (parent === current) return safeRealpath(startDir)
    current = parent
  }
}

/** Reads HEAD SHA and branch name directly from `.git` when possible, falling back to `git`. */
export function readGitHead(repoRoot: string): { sha: string | null; branch: string | null } {
  const dotGit = join(repoRoot, '.git')
  if (!existsSync(dotGit)) return { sha: null, branch: null }
  try {
    let gitDir = dotGit
    if (!statSync(dotGit).isDirectory()) {
      const pointer = readFileSync(dotGit, 'utf8').trim()
      const match = /^gitdir:\s*(.+)$/.exec(pointer)
      if (!match?.[1]) return { sha: null, branch: null }
      gitDir = resolve(repoRoot, match[1])
    }
    const head = readFileSync(join(gitDir, 'HEAD'), 'utf8').trim()
    if (head.startsWith('ref:')) {
      const ref = head.slice(4).trim()
      const branch = ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ref
      const refPath = join(gitDir, ref)
      if (existsSync(refPath)) {
        const sha = readFileSync(refPath, 'utf8').trim()
        return { sha: sha || null, branch }
      }
      // Ref may live in packed-refs or a worktree commondir: fall back to git.
      const sha = gitRevParse(repoRoot, 'HEAD')
      return { sha, branch }
    }
    if (/^[0-9a-f]{7,40}$/i.test(head)) return { sha: head, branch: null }
  } catch {
    // Fall back to git below.
  }
  return {
    sha: gitRevParse(repoRoot, 'HEAD'),
    branch: gitRevParse(repoRoot, '--abbrev-ref', 'HEAD'),
  }
}

function gitRevParse(cwd: string, ...args: string[]): string | null {
  try {
    const out = execFileSync('git', ['rev-parse', ...args], {
      cwd,
      encoding: 'utf8',
      timeout: 1500,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
    return out && out !== 'HEAD' ? out : null
  } catch {
    return null
  }
}

/**
 * Normalizes a file path to a repo-relative POSIX path when inside `repoRoot`, or `~/…` when
 * inside `$HOME`. Never leaks absolute local paths for files inside the repo or home directory.
 */
export function normalizeSessionPath(repoRoot: string, rawPath: string): string {
  const trimmed = rawPath.trim()
  if (!trimmed) return ''
  const root = safeRealpath(repoRoot)
  const abs = isAbsolute(trimmed) ? resolve(trimmed) : resolve(root, trimmed)
  const rel = toPosix(relative(root, abs))
  if (rel === '') return '.'
  if (!rel.startsWith('..') && !isAbsolute(rel)) return rel
  // Try physical path in case of macOS /var -> /private/var symlink mismatch.
  const phys = safeRealpath(abs)
  const physRel = toPosix(relative(root, phys))
  if (physRel === '') return '.'
  if (!physRel.startsWith('..') && !isAbsolute(physRel)) return physRel
  const home = safeRealpath(homedir())
  const homeRel = toPosix(relative(home, phys))
  if (homeRel && !homeRel.startsWith('..') && !isAbsolute(homeRel)) return `~/${homeRel}`
  return toPosix(trimmed)
}

/** Extracts a skill name when a path points at a skill's `SKILL.md` or under a known skill dir. */
export function skillNameFromPath(relPath: string): string | undefined {
  const normalized = relPath.replace(/\\/g, '/')
  const match = /(?:^|\/)(?:\.agents|\.claude|\.cursor)\/skills\/([^/]+)(?:\/|$)/.exec(normalized)
  if (match?.[1]) return match[1]
  const skillMd = /(?:^|\/)skills\/([^/]+)\/SKILL\.md$/i.exec(normalized)
  if (skillMd?.[1]) return skillMd[1]
  return undefined
}

const PKG_RUNNERS = new Set(['npm', 'pnpm', 'yarn', 'bun'])
const SHELL_PREAMBLE = new Set([
  'cd',
  'pushd',
  'popd',
  'export',
  'unset',
  'set',
  'source',
  '.',
  'true',
  'pwd',
])

/** Summarizes a shell command line into its canonical program + primary subcommand for rollups. */
export function summarizeShellProgram(command: string): string {
  const segments = parseCommandLine(command)
  const target = segments.find((seg) => !SHELL_PREAMBLE.has(seg.program)) ?? segments[0]
  if (!target) {
    const cleaned = command
      .trim()
      .replace(/^(?:(?:cd|pushd|popd)\s+[^;&|]+(?:&&|;)\s*)+/i, '')
      .replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=\S+\s+)+/, '')
    const token = cleaned.split(/\s+/)[0] ?? ''
    return token.slice(0, 64)
  }
  if (PKG_RUNNERS.has(target.program)) {
    const args = target.args.filter((a) => !a.startsWith('-'))
    const sub = args[0] === 'run' || args[0] === 'exec' ? args[1] : args[0]
    return sub ? `${target.program} ${sub}` : target.program
  }
  if (target.program === 'git' || target.program === 'cargo' || target.program === 'go') {
    const sub = target.args.find((a) => !a.startsWith('-'))
    return sub ? `${target.program} ${sub}` : target.program
  }
  return target.program
}

/** Redacts secret-looking tokens and clips a shell command before persistence. */
export function sanitizeCommand(command: string): string {
  const oneLine = command.replace(/\s+/g, ' ').trim()
  const redacted = redactSecrets(oneLine)
  return redacted.length > MAX_COMMAND_CHARS
    ? `${redacted.slice(0, MAX_COMMAND_CHARS - 1)}…`
    : redacted
}

/**
 * Turns a raw user prompt into a short, single-line, secret-scrubbed thread title (<= 80 chars).
 * Strips Cursor/Claude XML envelope tags (e.g. `<timestamp>`, `<user_query>`, `<system_reminder>`).
 */
export function sanitizeSessionTitle(raw: string): string | null {
  let cleaned = raw
    .replace(/<timestamp>[\s\S]*?<\/timestamp>/gi, ' ')
    .replace(/<system[_-]reminder>[\s\S]*?<\/system[_-]reminder>/gi, ' ')
    .replace(/<\/?(?:user_query|attached_files|ide_opened_file|ide_selection)>/gi, ' ')
  // Collapse whitespace/newlines to single spaces and redact any accidental credentials.
  cleaned = redactSecrets(cleaned.replace(/\s+/g, ' ').trim())
  if (!cleaned) return null
  return cleaned.length > MAX_TITLE_CHARS ? `${cleaned.slice(0, MAX_TITLE_CHARS - 1)}…` : cleaned
}

/**
 * Synthesizes a fallback thread label from git branch and top touched repo-local directories
 * when no prompt title was captured.
 */
export function synthesizeFallbackTitle(
  gitBranch: string | null,
  events: ReadonlyArray<{ type: string; path?: string }>,
): string {
  const dirCounts = new Map<string, number>()
  const addPaths = (types: ReadonlySet<string>) => {
    for (const e of events) {
      if (!types.has(e.type) || !e.path) continue
      const p = e.path.replace(/\\/g, '/')
      if (p.startsWith('~/') || p.startsWith('/') || p.startsWith('../')) continue
      const parts = p.split('/').filter(Boolean)
      const dir =
        parts.length >= 3
          ? `${parts[0]}/${parts[1]}`
          : parts.length === 2
            ? (parts[0] as string)
            : parts[0]
      if (!dir) continue
      dirCounts.set(dir, (dirCounts.get(dir) ?? 0) + 1)
    }
  }
  addPaths(new Set(['file_edit']))
  if (dirCounts.size === 0) addPaths(new Set(['file_read']))
  const topDirs = [...dirCounts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 2)
    .map(([dir]) => dir)
  const parts: string[] = []
  if (gitBranch) parts.push(gitBranch)
  if (topDirs.length > 0) parts.push(topDirs.join(', '))
  return parts.length > 0 ? parts.join(' · ') : 'session'
}

const VALIDATION_PATTERN =
  /\b(?:(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:test[\w:-]*|lint[\w:-]*|typecheck[\w:-]*|check[\w:-]*|build[\w:-]*|format[\w:-]*|tsc[\w:-]*|docs[\w:-]*)|(?:npx\s+)?(?:tsc|vitest|jest|pytest|eslint|biome|ruff|pyright|typos)|cargo\s+(?:test|build|check|clippy)|go\s+(?:test|build|vet)|\.\/gradlew\s+\S+|node\s+--test)\b/i

/** Whether a shell command looks like a test, lint, typecheck, or build validation command. */
export function isValidationCommand(command: string): boolean {
  return VALIDATION_PATTERN.test(command)
}

/** Whether a shell command runs `git commit`. */
export function isGitCommitCommand(command: string): boolean {
  return parseCommandLine(command).some((seg) => seg.program === 'git' && seg.args[0] === 'commit')
}

export const SESSIONS_DB_RELATIVE = join('.reeval', 'sessions.db')
export const SESSIONS_SPOOL_RELATIVE = join('.reeval', 'sessions-spool')
export const SESSIONS_SPECS_RELATIVE = join('.reeval', 'specs.json')

export const sessionsDbPath = (repoRoot: string) => join(repoRoot, SESSIONS_DB_RELATIVE)
export const sessionsSpoolDir = (repoRoot: string) => join(repoRoot, SESSIONS_SPOOL_RELATIVE)
