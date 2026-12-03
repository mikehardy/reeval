// Repo root resolution, fast git metadata reading, and metadata-safe path/command helpers.
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { redactSecrets } from '../redact.ts'
import { parseCommandLine } from '../shell-commands.ts'

const MAX_COMMAND_CHARS = 512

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

/** Summarizes a shell command line into its canonical program + primary subcommand for rollups. */
export function summarizeShellProgram(command: string): string {
  const segments = parseCommandLine(command)
  const first = segments[0]
  if (!first) {
    const token = command.trim().split(/\s+/)[0] ?? ''
    return token.slice(0, 64)
  }
  if (PKG_RUNNERS.has(first.program)) {
    const args = first.args.filter((a) => !a.startsWith('-'))
    const sub = args[0] === 'run' || args[0] === 'exec' ? args[1] : args[0]
    return sub ? `${first.program} ${sub}` : first.program
  }
  if (first.program === 'git' || first.program === 'cargo' || first.program === 'go') {
    const sub = first.args.find((a) => !a.startsWith('-'))
    return sub ? `${first.program} ${sub}` : first.program
  }
  return first.program
}

/** Redacts secret-looking tokens and clips a shell command before persistence. */
export function sanitizeCommand(command: string): string {
  const oneLine = command.replace(/\s+/g, ' ').trim()
  const redacted = redactSecrets(oneLine)
  return redacted.length > MAX_COMMAND_CHARS
    ? `${redacted.slice(0, MAX_COMMAND_CHARS - 1)}…`
    : redacted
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
