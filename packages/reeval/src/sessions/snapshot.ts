// Context snapshotter: scans repo rules, skills, MCP configs, and spec-declared lazy doc bundles.
// Stores hashes, byte/line counts, and eager/lazy token estimates only — never file contents.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import picomatch from 'picomatch'
import { parse as parseYaml } from 'yaml'
import { sha256 } from '../ids.ts'
import { type GitCheckout, readCheckoutHead, resolveCheckout } from './paths.ts'
import type {
  ContextFileKind,
  ContextFileSnapshot,
  ContextSnapshot,
  SessionHarness,
  SessionSpec,
} from './types.ts'

/** Calibrated character-to-token divisor validated on real coding-agent markdown bundles. */
const CHARS_PER_TOKEN = 3.8

const IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  '.reeval',
  '.yarn',
  'dist',
  'build',
  'Pods',
  '.next',
  '.turbo',
  'coverage',
])

const MAX_SCAN_FILES = 1000
const MAX_LINK_DEPTH = 2

const CLAUDE_MD_FILES = new Set(['CLAUDE.md', '.claude/CLAUDE.md', 'CLAUDE.local.md'])
const CLAUDE_AGENTS_FILES = new Set(['AGENTS.md', '.claude/AGENTS.md'])

function isRegularFile(fullPath: string): boolean {
  try {
    return statSync(fullPath).isFile()
  } catch {
    return false
  }
}

export function estimateTokens(chars: number): number {
  if (chars <= 0) return 0
  return Math.ceil(chars / CHARS_PER_TOKEN)
}

/** Lazy tokens available from one context file for a specific harness (0 if eagerly loaded by it). */
export function harnessLazyTokens(
  file: Pick<
    ContextFileSnapshot,
    'kind' | 'eagerTokensClaude' | 'eagerTokensCursor' | 'lazyTokens'
  >,
  harness: SessionHarness,
): number {
  if (file.kind === 'mcp') return 0
  if (file.kind === 'rules' || file.kind === 'doc' || file.kind === 'spec_doc') {
    const eager = harness === 'claude-code' ? file.eagerTokensClaude : file.eagerTokensCursor
    if (eager > 0) return 0
  }
  return file.lazyTokens
}

/** Total lazy tokens available across a snapshot's files for a specific harness. */
export function snapshotLazyTokensForHarness(
  files: readonly Pick<
    ContextFileSnapshot,
    'kind' | 'eagerTokensClaude' | 'eagerTokensCursor' | 'lazyTokens'
  >[],
  harness: SessionHarness,
): number {
  let total = 0
  for (const file of files) total += harnessLazyTokens(file, harness)
  return total
}

function toPosix(p: string): string {
  return p.split(sep).join('/')
}

/** Extracts leading YAML frontmatter (`--- ... ---`) and body without retaining content. */
function splitFrontmatter(text: string): {
  frontmatterRaw: string
  frontmatter: Record<string, unknown> | null
  body: string
} {
  const clean = text.startsWith('\uFEFF') ? text.slice(1) : text
  const match = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(clean)
  if (!match) return { frontmatterRaw: '', frontmatter: null, body: clean }
  const frontmatterRaw = match[0]
  const body = clean.slice(frontmatterRaw.length)
  try {
    const parsed = parseYaml(match[1] ?? '')
    const obj = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
    return { frontmatterRaw, frontmatter: obj as Record<string, unknown> | null, body }
  } catch {
    return { frontmatterRaw, frontmatter: null, body }
  }
}

function parseGlobs(value: unknown): string[] | undefined {
  if (typeof value === 'string') {
    const list = value
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
    return list.length ? list : undefined
  }
  if (Array.isArray(value)) {
    const list = value.filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    return list.length ? list : undefined
  }
  return undefined
}

function walkDir(dir: string, out: string[], limit = MAX_SCAN_FILES): void {
  if (!existsSync(dir) || out.length >= limit) return
  let entries: import('node:fs').Dirent[]
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return
  }
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  for (const entry of entries) {
    if (out.length >= limit) return
    if (entry.isDirectory()) {
      if (IGNORED_DIRS.has(entry.name)) continue
      walkDir(join(dir, entry.name), out, limit)
    } else if (entry.isFile()) {
      out.push(join(dir, entry.name))
    }
  }
}

function walkMatchingGlobs(repoRoot: string, globs: readonly string[]): string[] {
  if (!globs.length) return []
  const matchers = globs.map((pattern) => picomatch(pattern, { dot: true }))
  const matched: string[] = []
  const stack = [repoRoot]
  while (stack.length > 0 && matched.length < MAX_SCAN_FILES) {
    const dir = stack.pop() as string
    let entries: import('node:fs').Dirent[]
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    for (const entry of entries) {
      if (matched.length >= MAX_SCAN_FILES) break
      const full = join(dir, entry.name)
      const rel = toPosix(relative(repoRoot, full))
      if (entry.isDirectory()) {
        if (IGNORED_DIRS.has(entry.name)) continue
        stack.push(full)
      } else if (entry.isFile()) {
        if (matchers.some((m) => m(rel))) matched.push(rel)
      }
    }
  }
  return matched
}

function countLines(text: string): number {
  if (!text) return 0
  let count = 1
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) count++
  }
  return text.endsWith('\n') ? count - 1 : count
}

function stripFencedCode(text: string): string {
  return text.replace(/^```[\s\S]*?^```[ \t]*$/gm, '')
}

function resolveLocalMarkdownTarget(
  repoRoot: string,
  sourceRel: string,
  rawTarget: string,
): string | null {
  let target = rawTarget.trim()
  if (target.startsWith('<') && target.endsWith('>')) target = target.slice(1, -1).trim()
  if (!target || target.startsWith('#')) return null
  if (/^[a-z][a-z0-9+.-]*:/i.test(target)) return null
  target = target.split('#')[0]?.split('?')[0]?.trim() ?? ''
  if (!target || !/\.mdx?$/i.test(target)) return null

  const clean = target.startsWith('/') ? target.slice(1) : target
  const sourceDir = dirname(join(repoRoot, sourceRel))
  const topDir = sourceRel.includes('/') ? sourceRel.split('/')[0] : undefined
  const candidates = target.startsWith('/')
    ? [
        // Try repo root first, then the source file's directory and top-level doc bundle directory
        // (e.g. `okf-bundle/index.md` linking to `/ios-spm-native-imports.md`).
        resolve(repoRoot, clean),
        resolve(sourceDir, clean),
        ...(topDir ? [resolve(repoRoot, topDir, clean)] : []),
      ]
    : [resolve(sourceDir, target), resolve(repoRoot, target)]

  for (const abs of candidates) {
    const rel = toPosix(relative(repoRoot, abs))
    if (!rel || rel.startsWith('..') || isAbsolute(rel)) continue
    if (rel.split('/').some((seg) => IGNORED_DIRS.has(seg))) continue
    try {
      if (existsSync(abs) && statSync(abs).isFile()) return rel
    } catch {}
  }
  return null
}

/** Extracts local repo `.md`/`.mdx` markdown links and `@path/to/file.md` imports from a doc. */
function extractLocalMarkdownRefs(
  repoRoot: string,
  sourceRel: string,
  text: string,
): { links: string[]; atImports: string[] } {
  const cleaned = stripFencedCode(text)
  const links = new Set<string>()
  const atImports = new Set<string>()

  // Standard markdown links `[label](relative/path.md)` (skipping image embeds `![...]`).
  const linkRe = /(?<!!)\[[^\]]*\]\(([^)\s]+)(?:\s+[^)]*)?\)/g
  for (const match of cleaned.matchAll(linkRe)) {
    const resolved = match[1] ? resolveLocalMarkdownTarget(repoRoot, sourceRel, match[1]) : null
    if (resolved && resolved !== sourceRel) links.add(resolved)
  }

  // Inline backtick-quoted local markdown paths (e.g. `` `okf-bundle/index.md` ``).
  const codeRefRe = /`([A-Za-z0-9_./-]+\.mdx?(?:#[A-Za-z0-9_./-]+)?)`/g
  for (const match of cleaned.matchAll(codeRefRe)) {
    const resolved = match[1] ? resolveLocalMarkdownTarget(repoRoot, sourceRel, match[1]) : null
    if (resolved && resolved !== sourceRel) links.add(resolved)
  }

  // Native Claude Code `@path/to/file.md` imports (skipping email addresses like `a@b.md`).
  const importRe = /(?:^|[\s(>])@([A-Za-z0-9_./-]+\.mdx?)(?=[\s),.;:]|$)/gm
  for (const match of cleaned.matchAll(importRe)) {
    const resolved = match[1] ? resolveLocalMarkdownTarget(repoRoot, sourceRel, match[1]) : null
    if (resolved && resolved !== sourceRel) atImports.add(resolved)
  }

  return { links: [...links], atImports: [...atImports] }
}

function inspectFile(
  repoRoot: string,
  relPath: string,
  kind: ContextFileKind,
  claudeEagerImports: ReadonlySet<string>,
  hasClaudeMd: boolean,
): ContextFileSnapshot | null {
  const full = join(repoRoot, relPath)
  let buf: Buffer
  try {
    const st = statSync(full)
    if (!st.isFile()) return null
    buf = readFileSync(full)
  } catch {
    return null
  }
  const text = buf.toString('utf8')
  const fileHash = sha256(buf)
  const bytes = buf.byteLength
  const lines = countLines(text)
  const totalTokens = estimateTokens(text.length)

  if (kind === 'skill') {
    const { frontmatterRaw, body } = splitFrontmatter(text)
    const eager = frontmatterRaw ? estimateTokens(frontmatterRaw.length) : 0
    const lazy = frontmatterRaw ? estimateTokens(body.length) : totalTokens
    const match = /(?:^|\/)(?:\.agents|\.claude|\.cursor)\/skills\/([^/]+)\/SKILL\.md$/i.exec(
      relPath,
    )
    return {
      path: relPath,
      kind,
      sha256: fileHash,
      bytes,
      lines,
      eagerTokensClaude: eager,
      eagerTokensCursor: eager,
      lazyTokens: lazy,
      ...(match?.[1] ? { skillName: match[1] } : {}),
    }
  }

  if (kind === 'mcp') {
    const isCursorOnly = relPath.startsWith('.cursor/')
    return {
      path: relPath,
      kind,
      sha256: fileHash,
      bytes,
      lines,
      eagerTokensClaude: isCursorOnly ? 0 : totalTokens,
      eagerTokensCursor: totalTokens,
      lazyTokens: 0,
    }
  }

  if (kind === 'spec_doc') {
    const claudeEager = claudeEagerImports.has(relPath)
    return {
      path: relPath,
      kind,
      sha256: fileHash,
      bytes,
      lines,
      eagerTokensClaude: claudeEager ? totalTokens : 0,
      eagerTokensCursor: 0,
      lazyTokens: totalTokens,
    }
  }

  if (kind === 'doc') {
    const claudeEager = claudeEagerImports.has(relPath)
    return {
      path: relPath,
      kind,
      sha256: fileHash,
      bytes,
      lines,
      eagerTokensClaude: claudeEager ? totalTokens : 0,
      eagerTokensCursor: 0,
      lazyTokens: totalTokens,
    }
  }

  // Rules files (`AGENTS.md`, `.claude/AGENTS.md`, `CLAUDE.md`, `.claude/CLAUDE.md`,
  // `CLAUDE.local.md`, `.claude/rules/*`, `.cursor/rules/*`, `.cursorrules`).
  // Claude Code loads `AGENTS.md` (and `.claude/AGENTS.md`) eagerly when no `CLAUDE*.md` exists.
  if (relPath === 'AGENTS.md') {
    const claudeEager = !hasClaudeMd || claudeEagerImports.has(relPath)
    return {
      path: relPath,
      kind,
      sha256: fileHash,
      bytes,
      lines,
      eagerTokensClaude: claudeEager ? totalTokens : 0,
      eagerTokensCursor: totalTokens,
      lazyTokens: claudeEager ? 0 : totalTokens,
    }
  }

  if (relPath === '.claude/AGENTS.md') {
    const claudeEager = !hasClaudeMd || claudeEagerImports.has(relPath)
    return {
      path: relPath,
      kind,
      sha256: fileHash,
      bytes,
      lines,
      eagerTokensClaude: claudeEager ? totalTokens : 0,
      eagerTokensCursor: 0,
      lazyTokens: claudeEager ? 0 : totalTokens,
    }
  }

  if (CLAUDE_MD_FILES.has(relPath)) {
    return {
      path: relPath,
      kind,
      sha256: fileHash,
      bytes,
      lines,
      eagerTokensClaude: totalTokens,
      eagerTokensCursor: 0,
      lazyTokens: 0,
    }
  }

  if (relPath.startsWith('.claude/rules/')) {
    const { frontmatter } = splitFrontmatter(text)
    const globs = parseGlobs(frontmatter?.paths ?? frontmatter?.globs)
    const eager = !globs
    return {
      path: relPath,
      kind,
      sha256: fileHash,
      bytes,
      lines,
      eagerTokensClaude: eager ? totalTokens : 0,
      eagerTokensCursor: 0,
      lazyTokens: eager ? 0 : totalTokens,
      ...(globs ? { globs } : {}),
    }
  }

  if (relPath === '.cursorrules') {
    return {
      path: relPath,
      kind,
      sha256: fileHash,
      bytes,
      lines,
      eagerTokensClaude: 0,
      eagerTokensCursor: totalTokens,
      lazyTokens: 0,
      alwaysApply: true,
    }
  }

  if (relPath.startsWith('.cursor/rules/')) {
    const { frontmatter } = splitFrontmatter(text)
    const alwaysApply = frontmatter?.alwaysApply === true
    const globs = parseGlobs(frontmatter?.globs)
    return {
      path: relPath,
      kind,
      sha256: fileHash,
      bytes,
      lines,
      eagerTokensClaude: 0,
      eagerTokensCursor: alwaysApply ? totalTokens : 0,
      lazyTokens: alwaysApply ? 0 : totalTokens,
      alwaysApply,
      ...(globs ? { globs } : {}),
    }
  }

  return {
    path: relPath,
    kind,
    sha256: fileHash,
    bytes,
    lines,
    eagerTokensClaude: 0,
    eagerTokensCursor: 0,
    lazyTokens: totalTokens,
  }
}

/**
 * Scans `repoRoot` for rules, skills, MCP configs, and any spec-declared lazy doc bundles.
 * Returns a deterministic content-addressed snapshot containing metadata only (never file contents).
 * `target` is a directory, or a checkout the caller already resolved.
 */
export function snapshotContext(
  target: string | GitCheckout,
  specs: readonly SessionSpec[] = [],
): ContextSnapshot {
  const checkout = typeof target === 'string' ? resolveCheckout(target) : target
  const { worktreeRoot, repoRoot } = checkout
  const { sha: gitSha, branch: gitBranch } = readCheckoutHead(checkout)

  const found = new Map<string, ContextFileKind>()
  const add = (rel: string, kind: ContextFileKind) => {
    const normalized = toPosix(rel)
    if (!found.has(normalized)) found.set(normalized, kind)
  }

  // Standard single-file rules and MCP configs.
  for (const file of [
    'AGENTS.md',
    '.claude/AGENTS.md',
    'CLAUDE.md',
    '.claude/CLAUDE.md',
    'CLAUDE.local.md',
    '.cursorrules',
  ]) {
    if (isRegularFile(join(worktreeRoot, file))) add(file, 'rules')
  }
  for (const file of ['.mcp.json', '.cursor/mcp.json']) {
    if (isRegularFile(join(worktreeRoot, file))) add(file, 'mcp')
  }

  // Standard rules directories.
  for (const dir of ['.cursor/rules', '.claude/rules']) {
    const files: string[] = []
    walkDir(join(worktreeRoot, dir), files)
    for (const full of files) {
      add(relative(worktreeRoot, full), 'rules')
    }
  }

  // Standard skill directories.
  for (const dir of ['.agents/skills', '.claude/skills', '.cursor/skills']) {
    const files: string[] = []
    walkDir(join(worktreeRoot, dir), files)
    for (const full of files) {
      if (basename(full).toLowerCase() === 'skill.md') {
        add(relative(worktreeRoot, full), 'skill')
      }
    }
  }

  // Spec-declared lazy doc bundles.
  const bundleGlobs = specs.flatMap((s) => s.bundleGlobs ?? [])
  for (const rel of walkMatchingGlobs(worktreeRoot, bundleGlobs)) {
    add(rel, 'spec_doc')
  }

  // Follow local relative `.md`/`.mdx` links and `@path/to/file.md` imports from rules files
  // up to MAX_LINK_DEPTH hops so linked knowledge bundles are discovered with zero config.
  const hasClaudeMd = [...CLAUDE_MD_FILES].some((f) => found.has(f))
  const claudeEagerImports = new Set<string>()
  const isClaudeEagerRoot = (rel: string, text: string): boolean => {
    if (CLAUDE_MD_FILES.has(rel)) return true
    if (!hasClaudeMd && CLAUDE_AGENTS_FILES.has(rel)) return true
    if (rel.startsWith('.claude/rules/')) {
      const { frontmatter } = splitFrontmatter(text)
      return !parseGlobs(frontmatter?.paths ?? frontmatter?.globs)
    }
    return false
  }

  const queue: Array<{ rel: string; depth: number; claudeEagerContext: boolean }> = []
  const visitedLinks = new Set<string>()
  const visitedClaudeEager = new Set<string>()
  for (const [rel, kind] of found) {
    if (kind !== 'rules') continue
    let eagerRoot = false
    if (
      CLAUDE_MD_FILES.has(rel) ||
      (!hasClaudeMd && CLAUDE_AGENTS_FILES.has(rel)) ||
      rel.startsWith('.claude/rules/')
    ) {
      try {
        eagerRoot = isClaudeEagerRoot(rel, readFileSync(join(worktreeRoot, rel), 'utf8'))
      } catch {}
    }
    queue.push({ rel, depth: 0, claudeEagerContext: eagerRoot })
  }

  while (queue.length > 0 && found.size < MAX_SCAN_FILES) {
    const item = queue.shift() as { rel: string; depth: number; claudeEagerContext: boolean }
    const alreadyVisited = item.claudeEagerContext
      ? visitedClaudeEager.has(item.rel)
      : visitedLinks.has(item.rel)
    if (alreadyVisited || item.depth >= MAX_LINK_DEPTH) continue
    visitedLinks.add(item.rel)
    if (item.claudeEagerContext) visitedClaudeEager.add(item.rel)

    let text: string
    try {
      text = readFileSync(join(worktreeRoot, item.rel), 'utf8')
    } catch {
      continue
    }
    const { links, atImports } = extractLocalMarkdownRefs(worktreeRoot, item.rel, text)

    for (const target of atImports) {
      if (item.claudeEagerContext) claudeEagerImports.add(target)
      if (!found.has(target) && found.size < MAX_SCAN_FILES) {
        add(target, 'doc')
      }
      queue.push({
        rel: target,
        depth: item.depth + 1,
        claudeEagerContext: item.claudeEagerContext,
      })
    }

    for (const target of links) {
      if (!found.has(target) && found.size < MAX_SCAN_FILES) {
        add(target, 'doc')
      }
      queue.push({ rel: target, depth: item.depth + 1, claudeEagerContext: false })
    }
  }

  const sortedPaths = [...found.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  const files: ContextFileSnapshot[] = []
  let eagerTokensClaude = 0
  let eagerTokensCursor = 0
  let lazyTokens = 0

  for (const rel of sortedPaths) {
    const kind = found.get(rel) as ContextFileKind
    const snap = inspectFile(worktreeRoot, rel, kind, claudeEagerImports, hasClaudeMd)
    if (!snap) continue
    files.push(snap)
    eagerTokensClaude += snap.eagerTokensClaude
    eagerTokensCursor += snap.eagerTokensCursor
    lazyTokens += snap.lazyTokens
  }

  const manifest = files.map((f) => `${f.path}\0${f.sha256}\n`).join('')
  const hash = sha256(manifest)

  return {
    hash,
    repoRoot,
    gitSha,
    gitBranch,
    eagerTokensClaude,
    eagerTokensCursor,
    lazyTokens,
    fileCount: files.length,
    files,
  }
}
