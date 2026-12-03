// Context snapshotter: scans repo rules, skills, MCP configs, and spec-declared lazy doc bundles.
// Stores hashes, byte/line counts, and eager/lazy token estimates only — never file contents.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { basename, join, relative, sep } from 'node:path'
import picomatch from 'picomatch'
import { parse as parseYaml } from 'yaml'
import { sha256 } from '../ids.ts'
import { readGitHead, resolveRepoRoot } from './paths.ts'
import type { ContextFileKind, ContextFileSnapshot, ContextSnapshot, SessionSpec } from './types.ts'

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

export function estimateTokens(chars: number): number {
  if (chars <= 0) return 0
  return Math.ceil(chars / CHARS_PER_TOKEN)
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

function inspectFile(
  repoRoot: string,
  relPath: string,
  kind: ContextFileKind,
  claudeImportsAgents: boolean,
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

  // Rules files (`AGENTS.md`, `CLAUDE.md`, `.claude/rules/*`, `.cursor/rules/*`, `.cursorrules`).
  if (relPath === 'AGENTS.md') {
    return {
      path: relPath,
      kind,
      sha256: fileHash,
      bytes,
      lines,
      eagerTokensClaude: claudeImportsAgents ? totalTokens : 0,
      eagerTokensCursor: totalTokens,
      lazyTokens: claudeImportsAgents ? 0 : totalTokens,
    }
  }

  if (relPath === 'CLAUDE.md' || relPath === '.claude/CLAUDE.md') {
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
 */
export function snapshotContext(
  startDir: string,
  specs: readonly SessionSpec[] = [],
): ContextSnapshot {
  const repoRoot = resolveRepoRoot(startDir)
  const { sha: gitSha, branch: gitBranch } = readGitHead(repoRoot)

  // Check whether CLAUDE.md explicitly imports AGENTS.md via `@AGENTS.md`.
  let claudeImportsAgents = false
  for (const claudeFile of ['CLAUDE.md', '.claude/CLAUDE.md']) {
    const full = join(repoRoot, claudeFile)
    if (existsSync(full)) {
      try {
        if (/(?:^|\s)@AGENTS\.md\b/.test(readFileSync(full, 'utf8'))) {
          claudeImportsAgents = true
        }
      } catch {}
    }
  }

  const found = new Map<string, ContextFileKind>()
  const add = (rel: string, kind: ContextFileKind) => {
    const normalized = toPosix(rel)
    if (!found.has(normalized)) found.set(normalized, kind)
  }

  // Standard single-file rules and MCP configs.
  for (const file of ['AGENTS.md', 'CLAUDE.md', '.claude/CLAUDE.md', '.cursorrules']) {
    if (existsSync(join(repoRoot, file))) add(file, 'rules')
  }
  for (const file of ['.mcp.json', '.cursor/mcp.json']) {
    if (existsSync(join(repoRoot, file))) add(file, 'mcp')
  }

  // Standard rules directories.
  for (const dir of ['.cursor/rules', '.claude/rules']) {
    const files: string[] = []
    walkDir(join(repoRoot, dir), files)
    for (const full of files) {
      add(relative(repoRoot, full), 'rules')
    }
  }

  // Standard skill directories.
  for (const dir of ['.agents/skills', '.claude/skills', '.cursor/skills']) {
    const files: string[] = []
    walkDir(join(repoRoot, dir), files)
    for (const full of files) {
      if (basename(full).toLowerCase() === 'skill.md') {
        add(relative(repoRoot, full), 'skill')
      }
    }
  }

  // Spec-declared lazy doc bundles.
  const bundleGlobs = specs.flatMap((s) => s.bundleGlobs ?? [])
  for (const rel of walkMatchingGlobs(repoRoot, bundleGlobs)) {
    add(rel, 'spec_doc')
  }

  const sortedPaths = [...found.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  const files: ContextFileSnapshot[] = []
  let eagerTokensClaude = 0
  let eagerTokensCursor = 0
  let lazyTokens = 0

  for (const rel of sortedPaths) {
    const kind = found.get(rel) as ContextFileKind
    const snap = inspectFile(repoRoot, rel, kind, claudeImportsAgents)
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
