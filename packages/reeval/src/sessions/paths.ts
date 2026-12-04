// Repo root resolution, fast git metadata reading, and metadata-safe path/command helpers.
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { configDir } from '../login/credentials.ts'
import { redactSecrets } from '../redact.ts'
import { parseCommandLine } from '../shell-commands.ts'
import type { SessionEventType } from './types.ts'

const MAX_COMMAND_CHARS = 512
const MAX_TITLE_CHARS = 80
const MAX_TOOL_DETAIL_CHARS = 256

const toPosix = (p: string) => p.split(sep).join('/')

export function safeRealpath(target: string): string {
  const resolved = resolve(target)
  try {
    return realpathSync(resolved)
  } catch {
    // Non-existent files (e.g. a newly written or deleted path) still need symlinked ancestors
    // resolved so paths like macOS `/var/...` normalize against `/private/var/...`.
    const tail: string[] = []
    let cur = resolved
    for (;;) {
      const parent = dirname(cur)
      if (parent === cur) return resolved
      tail.push(basename(cur))
      cur = parent
      try {
        return join(realpathSync(cur), ...tail.reverse())
      } catch {
        // Keep walking up until an ancestor exists on disk.
      }
    }
  }
}

function gitRevParseRaw(cwd: string, ...args: string[]): string | null {
  try {
    const out = execFileSync('git', ['rev-parse', ...args], {
      cwd,
      encoding: 'utf8',
      timeout: 1500,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
    return out || null
  } catch {
    return null
  }
}

/** Where a directory sits in git: its checkout, the repository that checkout shares, and their git directories. */
export type GitCheckout = {
  /** The checkout's top level: the main checkout or a linked worktree. */
  worktreeRoot: string
  /** The main checkout, or the bare repository's directory, that every linked worktree shares. */
  repoRoot: string
  /** This checkout's own git directory (`HEAD` lives here); null outside git. */
  gitDir: string | null
  /** The git directory every worktree shares (branch refs and `packed-refs` live here); null outside git. */
  commonDir: string | null
}

/**
 * The repository a checkout belongs to. A git directory that is its own common directory (a main
 * checkout, a submodule, a `--separate-git-dir` checkout) makes the checkout its own repository.
 * A linked worktree belongs to the checkout that owns the common `.git` directory, or to the bare
 * repository that is the common directory. Both the disk reader and the `git` fallback use this rule.
 */
function repoRootFor(worktreeRoot: string, gitDir: string, commonDir: string): string {
  if (gitDir === commonDir) return worktreeRoot
  return basename(commonDir) === '.git' ? dirname(commonDir) : commonDir
}

/**
 * Reads the checkout containing `start` from the `.git` entries on disk, without starting `git`:
 * the hooks run on every agent event, so each `git` process adds to the agent's latency. A `.git`
 * directory is a main checkout; a `.git` file points at a linked worktree's git directory, whose
 * `commondir` names the shared one. A git directory without `commondir` (a submodule, or a
 * `--separate-git-dir` checkout) is its own repository. Returns null when no `.git` is found or it
 * can't be read, so the caller can ask `git`.
 */
function readCheckoutFromDisk(start: string): GitCheckout | null {
  let current = start
  for (;;) {
    const dotGit = join(current, '.git')
    let isDir: boolean | null = null
    try {
      isDir = statSync(dotGit).isDirectory()
    } catch {}
    if (isDir === true) {
      return { worktreeRoot: current, repoRoot: current, gitDir: dotGit, commonDir: dotGit }
    }
    if (isDir === false) {
      try {
        const match = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, 'utf8'))
        if (!match?.[1]) return null
        const gitDir = safeRealpath(resolve(current, match[1].trim()))
        const commondirFile = join(gitDir, 'commondir')
        const commonDir = existsSync(commondirFile)
          ? safeRealpath(resolve(gitDir, readFileSync(commondirFile, 'utf8').trim()))
          : gitDir
        return {
          worktreeRoot: current,
          repoRoot: repoRootFor(current, gitDir, commonDir),
          gitDir,
          commonDir,
        }
      } catch {
        return null
      }
    }
    const parent = dirname(current)
    if (parent === current) return null
    current = parent
  }
}

/**
 * Asks `git` for the checkout containing `start`, in one process, when the disk reader can't (a
 * ref or `.git` layout it doesn't know, or a bare repository, which has no `.git` entry).
 * `--show-cdup` rather than `--show-toplevel`: in a bare repository it prints nothing instead of
 * failing the whole call, and the bare repository's directory is then the checkout and the repo.
 */
export function readCheckoutFromGit(start: string): GitCheckout | null {
  const out = gitRevParseRaw(
    start,
    '--git-dir',
    '--git-common-dir',
    '--is-bare-repository',
    '--show-cdup',
  )
  if (!out) return null
  const [gitDirLine, commonDirLine, bareLine, cdupLine] = out.split('\n')
  if (!gitDirLine || !commonDirLine) return null
  const gitDir = safeRealpath(resolve(start, gitDirLine))
  const commonDir = safeRealpath(resolve(start, commonDirLine))
  if (bareLine === 'true') {
    return { worktreeRoot: commonDir, repoRoot: commonDir, gitDir, commonDir }
  }
  // A checkout's top level prints an empty `--show-cdup` line, which the trim drops.
  const worktreeRoot = safeRealpath(resolve(start, cdupLine ?? ''))
  return { worktreeRoot, repoRoot: repoRootFor(worktreeRoot, gitDir, commonDir), gitDir, commonDir }
}

/**
 * Resolves where `startDir` sits in git: from the `.git` entries on disk, then from one
 * `git rev-parse`, then as a plain directory outside git. Linked worktrees resolve `repoRoot` to
 * the main checkout, so their sessions share one `repo_root` and spool directory after the worktree
 * is removed. A hook event resolves this once and passes it on, rather than re-reading `.git` for
 * each root it needs.
 */
export function resolveCheckout(startDir: string): GitCheckout {
  const start = safeRealpath(startDir)
  return (
    readCheckoutFromDisk(start) ??
    readCheckoutFromGit(start) ?? {
      worktreeRoot: start,
      repoRoot: start,
      gitDir: null,
      commonDir: null,
    }
  )
}

/** The checkout root containing `startDir`: the main checkout or a linked worktree. */
export function resolveWorktreeRoot(startDir: string): string {
  return resolveCheckout(startDir).worktreeRoot
}

/** The repository root for `startDir`, with linked worktrees collapsed to the main checkout. */
export function resolveRepoRoot(startDir: string): string {
  return resolveCheckout(startDir).repoRoot
}

/** Finds `ref`'s SHA as a loose ref in `gitDir` or `commonDir`, or in `commonDir`'s `packed-refs`. */
function readRefFromDisk(gitDir: string, commonDir: string, ref: string): string | null {
  for (const dir of gitDir === commonDir ? [gitDir] : [gitDir, commonDir]) {
    const refPath = join(dir, ref)
    if (existsSync(refPath)) {
      const value = readFileSync(refPath, 'utf8').trim()
      if (/^[0-9a-f]{7,64}$/i.test(value)) return value
    }
  }
  const packed = join(commonDir, 'packed-refs')
  if (!existsSync(packed)) return null
  for (const line of readFileSync(packed, 'utf8').split('\n')) {
    const [sha, name] = line.trim().split(' ')
    if (name === ref && sha && /^[0-9a-f]{40,64}$/i.test(sha)) return sha
  }
  return null
}

/**
 * Reads HEAD SHA and branch name for the checkout at `worktreeRoot` from disk (a linked worktree's
 * branch refs live in the shared git directory), falling back to `git`.
 */
export function readGitHead(worktreeRoot: string): { sha: string | null; branch: string | null } {
  return readCheckoutHead(resolveCheckout(worktreeRoot))
}

/** {@link readGitHead} for a checkout already resolved by {@link resolveCheckout}. */
export function readCheckoutHead(checkout: GitCheckout): {
  sha: string | null
  branch: string | null
} {
  const { worktreeRoot, gitDir, commonDir } = checkout
  if (!gitDir || !commonDir || !existsSync(join(worktreeRoot, '.git'))) {
    return { sha: null, branch: null }
  }
  try {
    const head = readFileSync(join(gitDir, 'HEAD'), 'utf8').trim()
    if (head.startsWith('ref:')) {
      const ref = head.slice(4).trim()
      const branch = ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ref
      const sha = readRefFromDisk(gitDir, commonDir, ref)
      if (sha) return { sha, branch }
      // An unborn branch, or a ref backend this reader doesn't know: ask git.
      return { sha: gitRevParse(worktreeRoot, 'HEAD'), branch }
    }
    if (/^[0-9a-f]{7,64}$/i.test(head)) return { sha: head, branch: null }
  } catch {
    // Fall back to git below.
  }
  return {
    sha: gitRevParse(worktreeRoot, 'HEAD'),
    branch: gitRevParse(worktreeRoot, '--abbrev-ref', 'HEAD'),
  }
}

function gitRevParse(cwd: string, ...args: string[]): string | null {
  const out = gitRevParseRaw(cwd, ...args)
  return out && out !== 'HEAD' ? out : null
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
  eventType?: SessionEventType,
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

/** Redacts secret-looking tokens and clips a shell command before persistence. */
export function sanitizeCommand(command: string): string {
  const oneLine = command.replace(/\s+/g, ' ').trim()
  const redacted = redactSecrets(oneLine)
  return redacted.length > MAX_COMMAND_CHARS
    ? `${redacted.slice(0, MAX_COMMAND_CHARS - 1)}…`
    : redacted
}

const INLINE_SECRET_RE =
  /\b((?:api[_-]?key|access[_-]?token|auth[_-]?token|token|secret|password|passwd|credential)\s*[:=]\s*|\bBearer\s+)([^\s'"&;,]+)/gi

function cleanArg(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined
  const collapsed = redactSecrets(
    value.replace(/\s+/g, ' ').trim().replace(INLINE_SECRET_RE, '$1[REDACTED]'),
  )
  if (!collapsed) return undefined
  return collapsed.length > max ? `${collapsed.slice(0, max - 1)}…` : collapsed
}

function safeUrlSummary(raw: string): string | undefined {
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  try {
    const parsed = new URL(trimmed)
    const pathname = parsed.pathname === '/' ? '' : parsed.pathname
    return cleanArg(`${parsed.host}${pathname}`, 90)
  } catch {
    return cleanArg(trimmed.split(/[?#]/)[0] ?? trimmed, 90)
  }
}

const GREP_DETAIL_TOOLS = new Set([
  'grep',
  'rg',
  'ripgrep',
  'search',
  'grep_search',
  'ripgrep_search',
  'codebase_search',
  'search_files',
  'semantic_search',
])
const GLOB_DETAIL_TOOLS = new Set(['glob', 'find_files', 'file_search', 'list_dir', 'ls'])
const WEB_SEARCH_TOOLS = new Set(['websearch', 'web_search'])
const WEB_FETCH_TOOLS = new Set(['webfetch', 'web_fetch', 'fetch'])
const TASK_DETAIL_TOOLS = new Set(['task', 'agent', 'subagent'])

/**
 * Extracts a short, secret-scrubbed, metadata-only argument summary for non-file/shell tools
 * (e.g. Grep pattern/path, Glob pattern/path, WebSearch query, WebFetch host/path, MCP args).
 * Never retains file contents, prompt bodies, or secret values.
 */
export function summarizeToolDetail(
  tool: string,
  input: Record<string, unknown>,
  repoRoot: string,
): string | undefined {
  const lower = tool.toLowerCase()

  const normPath = (raw: unknown): string | undefined => {
    if (typeof raw === 'string' && raw.trim()) {
      const norm = normalizeSessionPath(repoRoot, raw)
      return norm ? cleanArg(norm, 120) : undefined
    }
    if (Array.isArray(raw)) {
      const paths = raw
        .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
        .slice(0, 2)
        .map((p) => normalizeSessionPath(repoRoot, p))
        .filter(Boolean)
      if (paths.length > 0) return cleanArg(paths.join(', '), 120)
    }
    return undefined
  }

  const finish = (parts: Array<string | undefined>): string | undefined => {
    const joined = parts.filter((p): p is string => !!p).join(' ')
    if (!joined) return undefined
    return joined.length > MAX_TOOL_DETAIL_CHARS
      ? `${joined.slice(0, MAX_TOOL_DETAIL_CHARS - 1)}…`
      : joined
  }

  if (GREP_DETAIL_TOOLS.has(lower)) {
    const pattern = cleanArg(
      input.pattern ??
        input.query ??
        input.regex ??
        input.search ??
        input.search_term ??
        input.text ??
        input.needle,
      120,
    )
    const path = normPath(
      input.path ??
        input.directory ??
        input.target_directory ??
        input.target_directories ??
        input.search_path ??
        input.dir ??
        input.cwd,
    )
    const glob = cleanArg(
      input.glob ??
        input.glob_pattern ??
        input.file_pattern ??
        input.include ??
        input.include_pattern ??
        input.type,
      60,
    )
    return finish([pattern ? `"${pattern}"` : undefined, path, glob])
  }

  if (GLOB_DETAIL_TOOLS.has(lower)) {
    const pattern = cleanArg(input.glob_pattern ?? input.pattern ?? input.glob ?? input.query, 120)
    const path = normPath(
      input.target_directory ??
        input.path ??
        input.directory ??
        input.dir ??
        input.target_directories,
    )
    return finish([pattern, path])
  }

  if (WEB_SEARCH_TOOLS.has(lower)) {
    const query = cleanArg(input.query ?? input.search_term ?? input.q, 90)
    return query ? `"${query}"` : undefined
  }

  if (WEB_FETCH_TOOLS.has(lower)) {
    const rawUrl =
      typeof input.url === 'string' ? input.url : typeof input.uri === 'string' ? input.uri : ''
    return rawUrl ? safeUrlSummary(rawUrl) : undefined
  }

  if (TASK_DETAIL_TOOLS.has(lower)) {
    const sub = cleanArg(input.subagent_type, 30)
    const desc = cleanArg(input.description, 80)
    if (sub && desc) return finish([`${sub}: ${desc}`])
    return finish([sub ?? desc])
  }

  // Generic/MCP fallback: inspect only an allowlist of safe metadata keys.
  const parts: string[] = []
  const urlVal =
    typeof input.url === 'string' ? input.url : typeof input.uri === 'string' ? input.uri : ''
  if (urlVal) {
    const u = safeUrlSummary(urlVal)
    if (u) parts.push(u)
  }
  const queryVal = cleanArg(input.query ?? input.pattern ?? input.search_term, 60)
  if (queryVal) parts.push(`"${queryVal}"`)
  const pathVal = normPath(
    input.path ?? input.file_path ?? input.filePath ?? input.target_directory ?? input.directory,
  )
  if (pathVal) parts.push(pathVal)
  const cmdVal = cleanArg(input.command ?? input.cmd, 60)
  if (cmdVal) parts.push(cmdVal)
  const owner = cleanArg(input.owner, 30)
  const repo = cleanArg(input.repo, 40)
  if (owner && repo) parts.push(`${owner}/${repo}`)
  else if (repo) parts.push(repo)
  if (parts.length < 2) {
    for (const key of ['name', 'symbol', 'topic', 'title', 'id', 'branch']) {
      const val = cleanArg(input[key], 50)
      if (val) {
        parts.push(val)
        if (parts.length >= 2) break
      }
    }
  }
  return finish(parts.slice(0, 2))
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

export const SESSIONS_DB_ENV = 'REEVAL_SESSIONS_DB'
export const SESSIONS_SPOOL_RELATIVE = join('.reeval', 'sessions-spool')
export const SESSIONS_SPECS_RELATIVE = join('.reeval', 'specs.json')

/**
 * Global SQLite path for `reeval sessions`: `REEVAL_SESSIONS_DB` when set, else
 * `join(configDir(env), 'sessions.db')` alongside `reeval login`'s credentials.
 */
export function sessionsDbPath(env: NodeJS.ProcessEnv = process.env): string {
  const override = env[SESSIONS_DB_ENV]?.trim()
  if (override) return resolve(override)
  return join(configDir(env), 'sessions.db')
}

export const sessionsSpoolDir = (repoRoot: string) => join(repoRoot, SESSIONS_SPOOL_RELATIVE)
