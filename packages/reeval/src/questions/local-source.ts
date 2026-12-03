// Local CLI & Studio `EvalQuerySource` backed by an assembled EvalEntry + masked run artifacts.
// Never reads unmasked host files, raw workspaces, or secrets.
import { createReadStream } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { join, posix } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { createGunzip } from 'node:zlib'
import { readTarStream } from '@reeval/sandbox-docker'
import { safeZipPath } from '../archive/zip.ts'
import {
  type CellRecord,
  type EvalEntry,
  type FileRef,
  type TrialRecord,
  WORKSPACE_RAW_LIMIT,
  type WorkspaceManifest,
} from '../history/types.ts'
import { clip } from '../text.ts'
import type { GradeRecord } from '../types.ts'
import { parseTrajectory, type TrajectoryLine } from '../view/model.ts'
import { readableWorkspaceManifest } from '../view/record.ts'
import type {
  AggregateGroupRow,
  AggregateTrialsQuery,
  AggregateTrialsResult,
  EvalQuerySource,
  EvalQuestionCellMetrics,
  EvalQuestionContext,
  EvalQuestionGraderMeta,
  EvalQuestionTrialRow,
  GraderResultRow,
  GraderResultsQuery,
  SearchTrialMatch,
  SearchTrialsQuery,
  ToolCallRow,
  ToolCallsQuery,
  TranscriptFullEntry,
  TranscriptStepOutline,
  TrialDiffQuery,
  TrialDiffResult,
  TrialFileQuery,
  TrialFileResult,
  TrialTranscriptQuery,
  TrialTranscriptResult,
} from './types.ts'

const MAX_DIFF_LINES = 400
const DEFAULT_DIFF_LINES = 200
const MAX_DIFF_CHARS = 16 * 1024
const MAX_FILE_LINES = 400
const DEFAULT_FILE_LINES = 200
const MAX_FILE_CHARS = 16 * 1024
const MAX_TOOL_CALLS = 200
const DEFAULT_TOOL_CALLS = 50
const MAX_SEARCH_MATCHES = 100
const DEFAULT_SEARCH_MATCHES = 25
const MAX_TRANSCRIPT_STEPS = 50
const MAX_SNIPPET_CHARS = 240
const MAX_ARGS_CHARS = 200
const MAX_ENTRY_TEXT_CHARS = 2000

export type ArtifactOverlay = {
  readBytes(path: string): Promise<Buffer | null>
  filePath?(path: string): string | null
}

function safeRelPath(path: string): string | null {
  try {
    const clean = safeZipPath(path)
    return clean === path ? clean : null
  } catch {
    return null
  }
}

function isBinary(bytes: Buffer): boolean {
  const sample = bytes.subarray(0, Math.min(bytes.length, 4096))
  for (let i = 0; i < sample.length; i++) {
    if (sample[i] === 0) return true
  }
  return false
}

function gradeAnswer(g: GradeRecord): string | null {
  const callAnswer = g.judge?.calls?.[0]?.answer
  if (typeof callAnswer === 'string') return callAnswer
  if (typeof g.grade === 'string') return g.grade
  return null
}

function gradeReason(g: GradeRecord): string | null {
  if (g.error) return g.error
  if (
    g.grade &&
    typeof g.grade === 'object' &&
    !Array.isArray(g.grade) &&
    typeof (g.grade as Record<string, unknown>).reason === 'string'
  ) {
    return (g.grade as Record<string, unknown>).reason as string
  }
  if (typeof g.grade === 'string' && g.score !== null && g.score < 1) return g.grade
  return null
}

function gradePassed(g: GradeRecord): boolean {
  if (g.error) return false
  if (g.score === null) return true
  return g.score >= 1
}

function variantName(cell: CellRecord | undefined): string {
  if (!cell) return 'default'
  return cell.environment ?? cell.variant ?? cell.key
}

function agentName(cell: CellRecord | undefined): string {
  if (!cell) return 'unknown'
  return cell.agent?.id ?? cell.harness
}

function summarizeArgs(input: unknown): string {
  if (input === undefined || input === null) return ''
  const raw = typeof input === 'string' ? input : JSON.stringify(input)
  return clip(raw.replace(/\s+/g, ' '), MAX_ARGS_CHARS)
}

function parseDiffSections(patch: string): Array<{ path: string; lines: string[] }> {
  if (!patch.trim()) return []
  const sections: Array<{ path: string; lines: string[] }> = []
  let current: { path: string; lines: string[] } | null = null
  for (const line of patch.split('\n')) {
    const m = /^diff --git a\/(.+?) b\/(.+)$/.exec(line)
    if (m) {
      current = { path: m[2] as string, lines: [line] }
      sections.push(current)
      continue
    }
    if (!current) {
      current = { path: '', lines: [line] }
      sections.push(current)
    } else {
      current.lines.push(line)
    }
  }
  return sections
}

function matchesPathFilter(filePath: string, filter: string): boolean {
  const clean = filter.replace(/^\.\/+/, '')
  if (!clean) return true
  if (filePath === clean || filePath.startsWith(`${clean}/`) || filePath.startsWith(clean)) {
    return true
  }
  if (clean.includes('*')) {
    const escaped = clean
      .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
      .replace(/\*\*/g, '.*')
      .replace(/\*/g, '[^/]*')
    return new RegExp(`^${escaped}$`).test(filePath)
  }
  return false
}

const NESTED_QUANTIFIER = /(\([^)]*[+*?][^)]*\)|\[[^\]]+\][+*?]|\.[+*?])\s*[+*?{]/

export function buildMatcher(pattern: string): (text: string) => boolean {
  const trimmed = pattern.slice(0, 200)
  const fallback = () => {
    const lower = trimmed.toLowerCase()
    return (text: string) => text.toLowerCase().includes(lower)
  }
  if (NESTED_QUANTIFIER.test(trimmed)) return fallback()
  try {
    const re = new RegExp(trimmed, 'i')
    return (text: string) => re.test(text)
  } catch {
    return fallback()
  }
}

function extractSnippet(text: string, matcher: (s: string) => boolean): string {
  const lines = text.split('\n')
  const idx = lines.findIndex((l) => matcher(l))
  const raw = (idx >= 0 ? (lines[idx] ?? text) : text).trim().replace(/\s+/g, ' ')
  if (raw.length <= MAX_SNIPPET_CHARS) return raw
  // Center the window around a match when the line exceeds MAX_SNIPPET_CHARS so
  // callers re-verifying against the snippet still see the matching region.
  const half = Math.floor(MAX_SNIPPET_CHARS / 2)
  for (let start = 0; start < raw.length; start += Math.max(1, half - 16)) {
    const slice = raw.slice(start, start + MAX_SNIPPET_CHARS)
    if (matcher(slice)) {
      const prefix = start > 0 ? '…' : ''
      const suffix = start + MAX_SNIPPET_CHARS < raw.length ? '…' : ''
      return `${prefix}${slice}${suffix}`
    }
  }
  return clip(raw, MAX_SNIPPET_CHARS)
}

export function quantile(sorted: number[], p: number): number | null {
  if (!sorted.length) return null
  if (sorted.length === 1) return sorted[0] as number
  const pos = (sorted.length - 1) * p
  const lo = Math.floor(pos)
  const hi = Math.ceil(pos)
  const a = sorted[lo] as number
  const b = sorted[hi] as number
  return a + (b - a) * (pos - lo)
}

function resolveWorkspaceLink(manifest: WorkspaceManifest, targetPath: string): string | null {
  const files = new Map(manifest.files.map((f) => [f.path, f]))
  let rest = targetPath.replace(/^\/+/, '').split('/').filter(Boolean)
  let at: string[] = []
  let links = 0
  while (rest.length) {
    const part = rest.shift() as string
    if (part === '.' || !part) continue
    if (part === '..') return null
    const here = [...at, part].join('/')
    const linkTarget = files.get(here)?.target
    if (linkTarget === undefined) {
      at.push(part)
      continue
    }
    if (++links > 40 || linkTarget.startsWith('/')) return null
    const joined = posix.normalize(posix.join(posix.dirname(here), linkTarget))
    if (joined === '..' || joined.startsWith('../')) return null
    rest = [...(joined === '.' ? [] : joined.split('/')), ...rest]
    at = []
  }
  const resolved = at.join('/')
  const entry = files.get(resolved)
  return entry && entry.target === undefined ? resolved : null
}

async function readFromTarGz(source: string | Buffer, filePath: string): Promise<Buffer | null> {
  if (typeof source === 'string') {
    const info = await stat(source).catch(() => null)
    if (!info?.isFile()) return null
  }
  const gunzip = createGunzip()
  const stream = typeof source === 'string' ? createReadStream(source) : Readable.from([source])
  stream.on('error', () => {})
  pipeline(stream, gunzip).catch(() => {})
  let raw = 0
  async function* capped() {
    for await (const chunk of gunzip as AsyncIterable<Buffer>) {
      raw += chunk.length
      if (raw > WORKSPACE_RAW_LIMIT) return
      yield chunk
    }
  }
  try {
    for await (const entry of readTarStream(capped())) {
      if (entry.path === filePath && entry.type === 'file') return entry.data
    }
    return null
  } catch {
    return null
  } finally {
    stream.destroy()
    gunzip.destroy()
  }
}

async function searchTarGzFiles(
  source: string | Buffer,
  matcher: (s: string) => boolean,
  maxMatches: number,
): Promise<Array<{ path: string; line: number; snippet: string }>> {
  if (typeof source === 'string') {
    const info = await stat(source).catch(() => null)
    if (!info?.isFile()) return []
  }
  const gunzip = createGunzip()
  const stream = typeof source === 'string' ? createReadStream(source) : Readable.from([source])
  stream.on('error', () => {})
  pipeline(stream, gunzip).catch(() => {})
  let raw = 0
  const matches: Array<{ path: string; line: number; snippet: string }> = []
  async function* capped() {
    for await (const chunk of gunzip as AsyncIterable<Buffer>) {
      raw += chunk.length
      if (raw > WORKSPACE_RAW_LIMIT) return
      yield chunk
    }
  }
  try {
    for await (const entry of readTarStream(capped())) {
      if (entry.type !== 'file' || entry.data.length > 256 * 1024 || isBinary(entry.data)) continue
      const text = entry.data.toString('utf8')
      if (!matcher(text)) continue
      const lines = text.split('\n')
      for (let i = 0; i < lines.length; i++) {
        if (matcher(lines[i] ?? '')) {
          matches.push({
            path: entry.path,
            line: i + 1,
            snippet: extractSnippet(lines[i] ?? '', matcher),
          })
          if (matches.length >= maxMatches) return matches
        }
      }
    }
    return matches
  } catch {
    return matches
  } finally {
    stream.destroy()
    gunzip.destroy()
  }
}

function sliceLines(
  text: string,
  offset: number,
  limit: number,
  maxChars: number,
): { text: string; totalLines: number; truncated: boolean; nextOffset: number | null } {
  const lines = text.split('\n')
  const start = Math.max(0, Math.min(offset, lines.length))
  const end = Math.min(lines.length, start + limit)
  const chosen: string[] = []
  let chars = 0
  let actualEnd = start
  for (let i = start; i < end; i++) {
    const line = lines[i] ?? ''
    if (chosen.length > 0 && chars + line.length + 1 > maxChars) break
    chosen.push(line)
    chars += line.length + 1
    actualEnd = i + 1
  }
  const truncated = actualEnd < lines.length
  return {
    text: chosen.join('\n'),
    totalLines: lines.length,
    truncated,
    nextOffset: truncated ? actualEnd : null,
  }
}

export class LocalEvalQuerySource implements EvalQuerySource {
  readonly #evalEntry: EvalEntry
  readonly #overlay: ArtifactOverlay
  readonly #cellsByKey: Map<string, CellRecord>
  readonly #trialsById: Map<string, TrialRecord>
  readonly #trajectoryCache = new Map<string, TrajectoryLine[]>()
  readonly #diffCache = new Map<string, string>()

  constructor(evalEntry: EvalEntry, overlay: ArtifactOverlay) {
    this.#evalEntry = evalEntry
    this.#overlay = overlay
    this.#cellsByKey = new Map(evalEntry.cells.map((c) => [c.key, c]))
    this.#trialsById = new Map(evalEntry.trials.map((t) => [t.id, t]))
  }

  static fromRunDir(evalEntry: EvalEntry, runDir: string): LocalEvalQuerySource {
    return new LocalEvalQuerySource(evalEntry, {
      filePath(relPath: string) {
        const clean = safeRelPath(relPath)
        return clean ? join(runDir, ...clean.split('/')) : null
      },
      async readBytes(relPath: string) {
        const clean = safeRelPath(relPath)
        if (!clean) return null
        return readFile(join(runDir, ...clean.split('/'))).catch(() => null)
      },
    })
  }

  static fromAssembled(
    evalEntry: EvalEntry,
    bundle: {
      artifacts: Map<string, Uint8Array>
      moves: Map<string, string>
      copies: Map<string, string>
    },
  ): LocalEvalQuerySource {
    const byTo = new Map<string, string>()
    for (const [to, from] of bundle.moves) byTo.set(to, from)
    for (const [to, from] of bundle.copies) byTo.set(to, from)
    return new LocalEvalQuerySource(evalEntry, {
      filePath(relPath: string) {
        const clean = safeRelPath(relPath)
        if (!clean) return null
        return byTo.get(clean) ?? null
      },
      async readBytes(relPath: string) {
        const clean = safeRelPath(relPath)
        if (!clean) return null
        const mem = bundle.artifacts.get(clean)
        if (mem) return Buffer.isBuffer(mem) ? mem : Buffer.from(mem)
        const from = byTo.get(clean)
        if (!from) return null
        return readFile(from).catch(() => null)
      },
    })
  }

  async #readText(ref: FileRef | undefined): Promise<string | null> {
    if (!ref) return null
    const bytes = await this.#overlay.readBytes(ref.path)
    return bytes ? bytes.toString('utf8') : null
  }

  async #trajectory(trial: TrialRecord): Promise<TrajectoryLine[]> {
    const cached = this.#trajectoryCache.get(trial.id)
    if (cached) return cached
    const text = await this.#readText(trial.finalState.files.trajectory)
    const lines = text ? parseTrajectory(text) : []
    this.#trajectoryCache.set(trial.id, lines)
    return lines
  }

  async #diff(trial: TrialRecord): Promise<string> {
    const cached = this.#diffCache.get(trial.id)
    if (cached !== undefined) return cached
    const text = (await this.#readText(trial.finalState.files.diff)) ?? ''
    this.#diffCache.set(trial.id, text)
    return text
  }

  #trialOrThrow(trialId: string): TrialRecord {
    const trial = this.#trialsById.get(trialId)
    if (!trial) throw new Error(`Unknown trialId: ${trialId}`)
    return trial
  }

  async getContext(): Promise<EvalQuestionContext> {
    const e = this.#evalEntry
    const prompts = new Set<string>()
    for (const t of e.trials) {
      for (const turn of t.turns) {
        if (turn.prompt.trim()) prompts.add(clip(turn.prompt.trim(), 500))
      }
    }
    const graderMap = new Map<string, EvalQuestionGraderMeta>()
    for (const t of e.trials) {
      for (const g of t.grades ?? []) {
        if (!graderMap.has(g.grader)) graderMap.set(g.grader, { name: g.grader, kind: g.kind })
      }
    }
    const variants = [
      ...new Set(e.cells.filter((c) => c.role === 'variant').map((c) => variantName(c))),
    ]
    const agents = [...new Set(e.cells.map((c) => agentName(c)))]
    const cells: EvalQuestionCellMetrics[] = e.cells.map((c) => {
      const passAtK: Record<number, number> = {}
      for (const [k, v] of Object.entries(c.metrics?.passAtK ?? {})) {
        passAtK[Number(k)] = v
      }
      return {
        cellKey: c.key,
        agent: agentName(c),
        variant: variantName(c),
        role: c.role,
        passRate: c.metrics?.passRate ?? c.passRate,
        passAtK,
        passHatK: c.metrics?.passHatK ?? null,
        steps: c.metrics?.steps ?? null,
        passingSteps: c.metrics?.passingSteps ?? null,
        toolCalls: c.metrics?.toolCalls ?? null,
        passingToolCalls: c.metrics?.passingToolCalls ?? null,
        durationMs: c.metrics?.durationMs ?? null,
        passingDurationMs: c.metrics?.passingDurationMs ?? null,
        costUsd: c.metrics?.costUsd ?? null,
        costPerSuccess: c.metrics?.costPerSuccess ?? null,
        ...(c.lift
          ? {
              lift: {
                vs: c.lift.vs,
                points: c.lift.points,
                lo: c.lift.interval.lo,
                hi: c.lift.interval.hi,
                verdict: c.lift.withinNoise
                  ? 'within_noise'
                  : c.lift.points > 0
                    ? 'better'
                    : 'worse',
              },
            }
          : {}),
      }
    })
    const trials: EvalQuestionTrialRow[] = e.trials.map((t) => {
      const cell = this.#cellsByKey.get(t.cell)
      const failingGraders = (t.grades ?? [])
        .filter((g) => !gradePassed(g))
        .map((g) => ({
          grader: g.grader,
          reason: clip(gradeReason(g) ?? (g.score !== null ? `score ${g.score}` : 'failed'), 200),
        }))
      if (!failingGraders.length && t.outcome === 'fail' && t.error?.message) {
        failingGraders.push({ grader: t.error.kind, reason: clip(t.error.message, 200) })
      }
      return {
        trialId: t.id,
        agent: agentName(cell),
        variant: variantName(cell),
        outcome: t.outcome,
        score: t.score ?? null,
        tokens: {
          input: t.usage?.input ?? null,
          output: t.usage?.output ?? null,
          cacheRead: t.usage?.cacheRead ?? null,
          cacheWrite: t.usage?.cacheWrite ?? null,
          reasoning: t.usage?.reasoning ?? null,
        },
        steps: t.activity?.llmCalls ?? null,
        toolCalls: t.activity?.tools ?? 0,
        costUsd: t.cost?.usd ?? null,
        durationMs: t.durationMs,
        failingGraders,
      }
    })
    return {
      evalName: e.name,
      taskPrompts: [...prompts].slice(0, 10),
      compare: e.compare
        ? {
            baseline: e.compare.baseline,
            variants,
            agents,
          }
        : null,
      graders: [...graderMap.values()],
      minScore: e.minScore,
      cells,
      trials,
    }
  }

  async listGraderResults(query: GraderResultsQuery = {}): Promise<GraderResultRow[]> {
    const out: GraderResultRow[] = []
    for (const t of this.#evalEntry.trials) {
      if (query.trialId !== undefined && t.id !== query.trialId) continue
      const cell = this.#cellsByKey.get(t.cell)
      const agent = agentName(cell)
      const variant = variantName(cell)
      if (query.agent !== undefined && agent !== query.agent) continue
      if (query.variant !== undefined && variant !== query.variant) continue
      for (const g of t.grades ?? []) {
        if (query.grader !== undefined && g.grader !== query.grader) continue
        const passed = gradePassed(g)
        if (query.passed !== undefined && passed !== query.passed) continue
        out.push({
          trialId: t.id,
          agent,
          variant,
          grader: g.grader,
          kind: g.kind,
          score: g.score,
          passed,
          weight: g.weight,
          required: g.required,
          reason: gradeReason(g),
          answer: gradeAnswer(g),
          error: g.error ?? null,
        })
      }
    }
    return out
  }

  async listToolCalls(query: ToolCallsQuery = {}): Promise<ToolCallRow[]> {
    const offset = Math.max(0, query.offset ?? 0)
    // Allow MAX_TOOL_CALLS + 1 so callers probing `limit + 1` at the ceiling detect truncation.
    const limit = Math.min(MAX_TOOL_CALLS + 1, Math.max(1, query.limit ?? DEFAULT_TOOL_CALLS))
    const trials =
      query.trialId !== undefined ? [this.#trialOrThrow(query.trialId)] : this.#evalEntry.trials
    const all: ToolCallRow[] = []
    for (const t of trials) {
      const lines = await this.#trajectory(t)
      let stepSeq = 0
      for (const line of lines) {
        if (line.type === 'tool') {
          const step = line.step ?? ++stepSeq
          const status = line.ok === false ? 'error' : 'ok'
          if (query.toolName !== undefined && line.tool !== query.toolName) continue
          if (query.status !== undefined && status !== query.status) continue
          all.push({
            trialId: t.id,
            step,
            turn: line.turn,
            toolName: line.tool,
            argsSummary: summarizeArgs(line.input),
            status,
            error: status === 'error' ? summarizeArgs(line.output) || 'tool failed' : null,
            durationMs: line.durationMs ?? null,
          })
        } else if (line.type === 'file-edit') {
          const step = line.step ?? ++stepSeq
          const name = `file-edit:${line.kind}`
          if (
            query.toolName !== undefined &&
            name !== query.toolName &&
            'file-edit' !== query.toolName
          ) {
            continue
          }
          if (query.status === 'error') continue
          all.push({
            trialId: t.id,
            step,
            turn: line.turn,
            toolName: name,
            argsSummary: clip(line.path, MAX_ARGS_CHARS),
            status: 'ok',
            error: null,
            durationMs: line.durationMs ?? null,
          })
        } else if (line.type === 'web-search' || line.type === 'web-fetch') {
          const step = line.step ?? ++stepSeq
          const status = line.ok === false ? 'error' : 'ok'
          if (query.toolName !== undefined && line.type !== query.toolName) continue
          if (query.status !== undefined && status !== query.status) continue
          const arg = line.type === 'web-search' ? line.query : line.url
          all.push({
            trialId: t.id,
            step,
            turn: line.turn,
            toolName: line.type,
            argsSummary: clip(arg, MAX_ARGS_CHARS),
            status,
            error: status === 'error' ? summarizeArgs(line.output) || `${line.type} failed` : null,
            durationMs: line.durationMs ?? null,
          })
        }
      }
    }
    return all.slice(offset, offset + limit)
  }

  async getTrialDiff(query: TrialDiffQuery): Promise<TrialDiffResult> {
    const trial = this.#trialOrThrow(query.trialId)
    const patch = await this.#diff(trial)
    const allFiles = trial.finalState.changedFiles.map(({ status, path }) => ({ status, path }))
    const files = query.path
      ? allFiles.filter((f) => matchesPathFilter(f.path, query.path as string))
      : allFiles
    if (query.statOnly) {
      return {
        trialId: trial.id,
        files,
        diff: null,
        totalLines: patch ? patch.split('\n').length : 0,
        truncated: false,
        nextOffset: null,
      }
    }
    const filteredPatch = query.path
      ? parseDiffSections(patch)
          .filter((s) => matchesPathFilter(s.path, query.path as string))
          .flatMap((s) => s.lines)
          .join('\n')
      : patch
    if (!filteredPatch.trim()) {
      return {
        trialId: trial.id,
        files,
        diff: '',
        totalLines: 0,
        truncated: false,
        nextOffset: null,
      }
    }
    const offset = Math.max(0, query.offset ?? 0)
    const limit = Math.min(MAX_DIFF_LINES, Math.max(1, query.limit ?? DEFAULT_DIFF_LINES))
    const sliced = sliceLines(filteredPatch, offset, limit, MAX_DIFF_CHARS)
    return {
      trialId: trial.id,
      files,
      diff: sliced.text,
      totalLines: sliced.totalLines,
      truncated: sliced.truncated,
      nextOffset: sliced.nextOffset,
    }
  }

  async getTrialTranscript(query: TrialTranscriptQuery): Promise<TrialTranscriptResult> {
    const trial = this.#trialOrThrow(query.trialId)
    const mode = query.mode ?? 'outline'
    const lines = await this.#trajectory(trial)

    type StepBucket = {
      step: number
      turn: number
      texts: string[]
      tools: string[]
      tokens: TranscriptStepOutline['tokens']
      durationMs: number | null
      entries: TranscriptFullEntry[]
    }

    const buckets = new Map<string, StepBucket>()
    const ordered: StepBucket[] = []
    let nextSyntheticStep = 1
    let currentTurnStep = new Map<number, number>()

    const getBucket = (turn: number, explicitStep?: number): StepBucket => {
      const stepNum = explicitStep ?? currentTurnStep.get(turn) ?? nextSyntheticStep++
      currentTurnStep.set(turn, stepNum)
      const key = `${turn}:${stepNum}`
      let b = buckets.get(key)
      if (!b) {
        b = {
          step: ordered.length + 1,
          turn,
          texts: [],
          tools: [],
          tokens: {
            input: null,
            output: null,
            cacheRead: null,
            cacheWrite: null,
            reasoning: null,
          },
          durationMs: null,
          entries: [],
        }
        buckets.set(key, b)
        ordered.push(b)
      }
      return b
    }

    const addDuration = (b: StepBucket, ms: number | null | undefined) => {
      if (ms === null || ms === undefined) return
      b.durationMs = (b.durationMs ?? 0) + ms
    }

    const addTokens = (
      b: StepBucket,
      usage: {
        input: number
        output: number
        cacheRead: number
        cacheWrite: number
        reasoning: number | null
      },
    ) => {
      b.tokens.input = (b.tokens.input ?? 0) + usage.input
      b.tokens.output = (b.tokens.output ?? 0) + usage.output
      b.tokens.cacheRead = (b.tokens.cacheRead ?? 0) + usage.cacheRead
      b.tokens.cacheWrite = (b.tokens.cacheWrite ?? 0) + usage.cacheWrite
      if (usage.reasoning !== null) {
        b.tokens.reasoning = (b.tokens.reasoning ?? 0) + usage.reasoning
      }
    }

    // Track main model-call events per turn so we attach per-step tokens & latency cleanly.
    const modelCallsByTurn = new Map<
      number,
      Array<Extract<TrajectoryLine, { type: 'model-call' }>>
    >()
    for (const line of lines) {
      if (line.type === 'model-call' && line.role !== 'side') {
        const list = modelCallsByTurn.get(line.turn) ?? []
        list.push(line)
        modelCallsByTurn.set(line.turn, list)
      }
    }

    for (const line of lines) {
      if (line.type === 'prompt') {
        currentTurnStep = new Map()
        const b = getBucket(line.turn, 0)
        b.entries.push({
          step: b.step,
          turn: line.turn,
          type: 'prompt',
          text: clip(line.text, MAX_ENTRY_TEXT_CHARS),
        })
        continue
      }
      if (line.type === 'turn-end') {
        const turnBuckets = ordered.filter((b) => b.turn === line.turn)
        const last = turnBuckets.at(-1)
        if (last && last.durationMs === null) last.durationMs = line.durationMs
        continue
      }
      if (line.type === 'model-call' || line.type === 'decision') continue

      const explicitStep = 'step' in line ? line.step : undefined
      const b = getBucket(line.turn, explicitStep)
      if (line.type === 'text' || line.type === 'reasoning') {
        if (line.type === 'text' && line.text.trim()) b.texts.push(line.text.trim())
        addDuration(b, line.durationMs)
        b.entries.push({
          step: b.step,
          turn: line.turn,
          type: line.type,
          text: clip(line.text, MAX_ENTRY_TEXT_CHARS),
          durationMs: line.durationMs,
        })
      } else if (line.type === 'tool') {
        b.tools.push(line.tool)
        addDuration(b, line.durationMs)
        b.entries.push({
          step: b.step,
          turn: line.turn,
          type: 'tool',
          toolName: line.tool,
          input: clip(
            typeof line.input === 'string' ? line.input : JSON.stringify(line.input ?? ''),
            MAX_ENTRY_TEXT_CHARS,
          ),
          output: clip(
            typeof line.output === 'string' ? line.output : JSON.stringify(line.output ?? ''),
            MAX_ENTRY_TEXT_CHARS,
          ),
          ok: line.ok,
          durationMs: line.durationMs,
        })
      } else if (line.type === 'file-edit') {
        const name = `file-edit:${line.kind}`
        b.tools.push(name)
        addDuration(b, line.durationMs)
        b.entries.push({
          step: b.step,
          turn: line.turn,
          type: 'file-edit',
          toolName: name,
          text: `${line.kind} ${line.path}`,
          durationMs: line.durationMs,
        })
      } else if (line.type === 'web-search' || line.type === 'web-fetch') {
        b.tools.push(line.type)
        addDuration(b, line.durationMs)
        b.entries.push({
          step: b.step,
          turn: line.turn,
          type: line.type,
          toolName: line.type,
          text: line.type === 'web-search' ? line.query : line.url,
          ok: line.ok ?? null,
          durationMs: line.durationMs,
        })
      } else if (line.type === 'error' || line.type === 'retry') {
        b.texts.push(`${line.type}: ${line.message}`)
        b.entries.push({
          step: b.step,
          turn: line.turn,
          type: line.type,
          text: clip(line.message, MAX_ENTRY_TEXT_CHARS),
        })
      }
    }

    // Attach per-step tokens/latency from model-call events (or fall back to turn usage).
    const byTurn = new Map<number, StepBucket[]>()
    for (const b of ordered) {
      const list = byTurn.get(b.turn) ?? []
      list.push(b)
      byTurn.set(b.turn, list)
    }
    for (const [turnIdx, turnBuckets] of byTurn) {
      const calls = modelCallsByTurn.get(turnIdx) ?? []
      if (calls.length) {
        const nonPrompt = turnBuckets.filter(
          (b) => !(b.entries.length === 1 && b.entries[0]?.type === 'prompt'),
        )
        const targets = nonPrompt.length ? nonPrompt : turnBuckets
        for (let i = 0; i < calls.length; i++) {
          const call = calls[i]!
          const target = targets[Math.min(i, targets.length - 1)]
          if (!target) continue
          if (call.usage) addTokens(target, call.usage)
          if (call.durationMs) addDuration(target, call.durationMs)
        }
      } else {
        const turnUsage = trial.turns[turnIdx]?.usage
        const target = turnBuckets.at(-1)
        if (turnUsage && target) addTokens(target, turnUsage)
      }
    }

    // Fallback when no trajectory file was recorded: synthesize one step per recorded turn.
    if (!ordered.length && trial.turns.length) {
      trial.turns.forEach((turn, turnIdx) => {
        const step = turnIdx + 1
        ordered.push({
          step,
          turn: turnIdx,
          texts: turn.text ? [turn.text] : [],
          tools: [],
          tokens: {
            input: turn.usage?.input ?? null,
            output: turn.usage?.output ?? null,
            cacheRead: turn.usage?.cacheRead ?? null,
            cacheWrite: turn.usage?.cacheWrite ?? null,
            reasoning: turn.usage?.reasoning ?? null,
          },
          durationMs: turn.durationMs,
          entries: [
            { step, turn: turnIdx, type: 'prompt', text: clip(turn.prompt, MAX_ENTRY_TEXT_CHARS) },
            ...(turn.text
              ? [{ step, turn: turnIdx, type: 'text', text: clip(turn.text, MAX_ENTRY_TEXT_CHARS) }]
              : []),
          ],
        })
      })
    }

    const totalSteps = ordered.length
    const fromStep = Math.max(1, query.fromStep ?? 1)
    const maxTo = Math.min(totalSteps, fromStep + MAX_TRANSCRIPT_STEPS - 1)
    const toStep = query.toStep !== undefined ? Math.min(query.toStep, maxTo) : maxTo
    const window = ordered.filter((b) => b.step >= fromStep && b.step <= toStep)
    const truncated = toStep < totalSteps
    const nextStep = truncated ? toStep + 1 : null

    if (mode === 'outline') {
      const outline: TranscriptStepOutline[] = window.map((b) => {
        const summaryParts: string[] = []
        if (b.tools.length) summaryParts.push(`tools: ${b.tools.slice(0, 8).join(', ')}`)
        if (b.texts.length) summaryParts.push(clip(b.texts.join(' '), 180))
        if (!summaryParts.length && b.entries[0]?.type === 'prompt') {
          summaryParts.push(`prompt: ${clip(b.entries[0].text ?? '', 120)}`)
        }
        return {
          step: b.step,
          turn: b.turn,
          summary: summaryParts.join(' · ') || '(empty step)',
          toolCalls: b.tools,
          tokens: b.tokens,
          durationMs: b.durationMs,
        }
      })
      return { trialId: trial.id, mode, totalSteps, truncated, nextStep, outline }
    }

    const entries = window.flatMap((b) => b.entries)
    return { trialId: trial.id, mode, totalSteps, truncated, nextStep, entries }
  }

  async searchTrials(query: SearchTrialsQuery): Promise<SearchTrialMatch[]> {
    const matcher = buildMatcher(query.pattern)
    const limit = Math.min(
      MAX_SEARCH_MATCHES + 1,
      Math.max(1, query.limit ?? DEFAULT_SEARCH_MATCHES),
    )
    const wantedIds = query.trialIds ? new Set(query.trialIds) : null
    const matches: SearchTrialMatch[] = []

    for (const t of this.#evalEntry.trials) {
      if (matches.length >= limit) break
      if (wantedIds && !wantedIds.has(t.id)) continue
      const cell = this.#cellsByKey.get(t.cell)
      if (query.variant !== undefined && variantName(cell) !== query.variant) continue

      if (query.scope === 'graders') {
        for (const g of t.grades ?? []) {
          const text = [g.grader, gradeReason(g) ?? '', gradeAnswer(g) ?? '', g.error ?? ''].join(
            ' ',
          )
          if (matcher(text)) {
            matches.push({
              trialId: t.id,
              scope: 'graders',
              location: `grader:${g.grader}`,
              snippet: extractSnippet(text, matcher),
            })
            if (matches.length >= limit) break
          }
        }
      } else if (query.scope === 'diff') {
        const patch = await this.#diff(t)
        let currentFile = 'diff'
        const lines = patch.split('\n')
        for (let i = 0; i < lines.length; i++) {
          const line = lines[i] ?? ''
          const header = /^diff --git a\/.+? b\/(.+)$/.exec(line)
          if (header) currentFile = header[1] as string
          if (matcher(line)) {
            matches.push({
              trialId: t.id,
              scope: 'diff',
              location: `${currentFile}:${i + 1}`,
              snippet: clip(line.trim(), MAX_SNIPPET_CHARS),
            })
            if (matches.length >= limit) break
          }
        }
      } else if (query.scope === 'transcript') {
        const lines = await this.#trajectory(t)
        const stringifyFull = (v: unknown): string => {
          if (v === undefined || v === null) return ''
          const raw = typeof v === 'string' ? v : JSON.stringify(v)
          return raw.length > 65_536 ? raw.slice(0, 65_536) : raw
        }
        for (let i = 0; i < lines.length; i++) {
          const line = lines[i]!
          const text =
            'text' in line && typeof line.text === 'string'
              ? line.text
              : line.type === 'tool'
                ? `${line.tool} ${stringifyFull(line.input)} ${stringifyFull(line.output)}`
                : line.type === 'file-edit'
                  ? `file-edit:${line.kind} ${line.path}`
                  : line.type === 'web-search'
                    ? `web-search ${line.query}`
                    : line.type === 'web-fetch'
                      ? `web-fetch ${line.url}`
                      : line.type === 'error' || line.type === 'retry'
                        ? line.message
                        : ''
          if (text && matcher(text)) {
            const step =
              'step' in line && line.step !== undefined ? `step ${line.step}` : `line ${i + 1}`
            matches.push({
              trialId: t.id,
              scope: 'transcript',
              location: `turn ${line.turn + 1} · ${step}`,
              snippet: extractSnippet(text, matcher),
            })
            if (matches.length >= limit) break
          }
        }
      } else if (query.scope === 'files') {
        const wsRef = t.finalState.files.workspace
        if (wsRef) {
          const archiveSource =
            this.#overlay.filePath?.(wsRef.path) ?? (await this.#overlay.readBytes(wsRef.path))
          if (archiveSource) {
            const found = await searchTarGzFiles(archiveSource, matcher, limit - matches.length)
            for (const m of found) {
              matches.push({
                trialId: t.id,
                scope: 'files',
                location: `${m.path}:${m.line}`,
                snippet: m.snippet,
              })
              if (matches.length >= limit) break
            }
          }
        }
      }
    }
    return matches
  }

  async getTrialFile(query: TrialFileQuery): Promise<TrialFileResult> {
    const trial = this.#trialOrThrow(query.trialId)
    const normalizedPath = query.path.replace(/^\.\/+/, '')
    if (
      !normalizedPath ||
      normalizedPath.startsWith('/') ||
      normalizedPath.split('/').includes('..')
    ) {
      return {
        trialId: trial.id,
        path: query.path,
        found: false,
        content: null,
        totalLines: 0,
        truncated: false,
        nextOffset: null,
        note: 'invalid path: must be relative to workspace root',
      }
    }

    const offset = Math.max(0, (query.offset ?? 1) - 1)
    const limit = Math.min(MAX_FILE_LINES, Math.max(1, query.limit ?? DEFAULT_FILE_LINES))

    // 1. Try kept masked workspace archive.
    const { workspace, workspaceManifest } = trial.finalState.files
    if (workspace && workspaceManifest) {
      const manifestBytes = await this.#overlay.readBytes(workspaceManifest.path)
      if (manifestBytes) {
        const manifest = readableWorkspaceManifest(
          JSON.parse(manifestBytes.toString('utf8')),
          workspaceManifest.path,
        )
        const resolved = resolveWorkspaceLink(manifest, normalizedPath)
        if (resolved !== null) {
          const archiveSource =
            this.#overlay.filePath?.(workspace.path) ??
            (await this.#overlay.readBytes(workspace.path))
          if (archiveSource) {
            const data = await readFromTarGz(archiveSource, resolved)
            if (data) {
              if (isBinary(data)) {
                return {
                  trialId: trial.id,
                  path: normalizedPath,
                  found: true,
                  content: null,
                  totalLines: 0,
                  truncated: false,
                  nextOffset: null,
                  note: `binary file (${data.byteLength} bytes)`,
                }
              }
              const sliced = sliceLines(data.toString('utf8'), offset, limit, MAX_FILE_CHARS)
              return {
                trialId: trial.id,
                path: normalizedPath,
                found: true,
                content: sliced.text,
                totalLines: sliced.totalLines,
                truncated: sliced.truncated,
                nextOffset: sliced.nextOffset !== null ? sliced.nextOffset + 1 : null,
              }
            }
          }
        }
      }
    }

    // 2. Fall back to captured text artifacts by name or path suffix.
    const art = (trial.finalState.artifacts ?? []).find(
      (a) => a.name === normalizedPath || a.path.endsWith(`/${normalizedPath}`),
    )
    if (art) {
      const data = await this.#overlay.readBytes(art.path)
      if (data) {
        if (isBinary(data)) {
          return {
            trialId: trial.id,
            path: normalizedPath,
            found: true,
            content: null,
            totalLines: 0,
            truncated: false,
            nextOffset: null,
            note: `binary artifact (${data.byteLength} bytes)`,
          }
        }
        const sliced = sliceLines(data.toString('utf8'), offset, limit, MAX_FILE_CHARS)
        return {
          trialId: trial.id,
          path: normalizedPath,
          found: true,
          content: sliced.text,
          totalLines: sliced.totalLines,
          truncated: sliced.truncated,
          nextOffset: sliced.nextOffset !== null ? sliced.nextOffset + 1 : null,
        }
      }
    }

    return {
      trialId: trial.id,
      path: normalizedPath,
      found: false,
      content: null,
      totalLines: 0,
      truncated: false,
      nextOffset: null,
      note: workspace
        ? 'file not found in workspace snapshot or text artifacts'
        : 'workspace snapshot was not kept for this trial',
    }
  }

  async aggregateTrials(query: AggregateTrialsQuery): Promise<AggregateTrialsResult> {
    const metrics = new Set(query.metrics)
    const filters = query.filters ?? {}

    const trialValue = (t: TrialRecord, field: AggregateTrialsQuery['field']): number | null => {
      switch (field) {
        case 'inputTokens':
          return t.usage?.input ?? null
        case 'outputTokens':
          return t.usage?.output ?? null
        case 'cacheReadTokens':
          return t.usage?.cacheRead ?? null
        case 'cacheWriteTokens':
          return t.usage?.cacheWrite ?? null
        case 'reasoningTokens':
          return t.usage?.reasoning ?? null
        case 'steps':
          return t.activity?.llmCalls ?? null
        case 'toolCalls':
          return t.activity?.tools ?? 0
        case 'costUsd':
          return t.cost?.usd ?? null
        case 'durationMs':
          return t.durationMs
        case 'score':
          return t.score ?? null
        default:
          return null
      }
    }

    const filteredTrials = this.#evalEntry.trials.filter((t) => {
      const cell = this.#cellsByKey.get(t.cell)
      if (filters.variant !== undefined && variantName(cell) !== filters.variant) return false
      if (filters.agent !== undefined && agentName(cell) !== filters.agent) return false
      if (filters.outcome !== undefined && t.outcome !== filters.outcome) return false
      return true
    })

    const computeRow = (
      group: string,
      items: Array<{
        passed: boolean
        counted: boolean
        value: number | null
        choice?: string | null
      }>,
    ): AggregateGroupRow => {
      const row: AggregateGroupRow = { group, count: items.length }
      if (metrics.has('passRate')) {
        const counted = items.filter((x) => x.counted)
        const passed = counted.filter((x) => x.passed).length
        row.passRate = counted.length ? passed / counted.length : null
      }
      const nums = items
        .map((x) => x.value)
        .filter((v): v is number => v !== null && Number.isFinite(v))
        .sort((a, b) => a - b)
      if (metrics.has('sum')) row.sum = nums.length ? nums.reduce((a, b) => a + b, 0) : null
      if (metrics.has('mean')) {
        row.mean = nums.length ? nums.reduce((a, b) => a + b, 0) / nums.length : null
      }
      if (metrics.has('median')) row.median = quantile(nums, 0.5)
      if (metrics.has('p95')) row.p95 = quantile(nums, 0.95)
      const choices: Record<string, number> = {}
      let hasChoices = false
      for (const item of items) {
        if (item.choice) {
          choices[item.choice] = (choices[item.choice] ?? 0) + 1
          hasChoices = true
        }
      }
      if (hasChoices) row.choices = choices
      return row
    }

    if (query.groupBy === 'grader') {
      const buckets = new Map<
        string,
        Array<{ passed: boolean; counted: boolean; value: number | null; choice: string | null }>
      >()
      for (const t of filteredTrials) {
        for (const g of t.grades ?? []) {
          if (filters.grader !== undefined && g.grader !== filters.grader) continue
          const list = buckets.get(g.grader) ?? []
          list.push({
            passed: gradePassed(g),
            counted: g.score !== null || g.error !== undefined,
            value:
              query.field === 'score' || query.field === undefined
                ? g.score
                : trialValue(t, query.field),
            choice: gradeAnswer(g),
          })
          buckets.set(g.grader, list)
        }
      }
      return {
        groupBy: query.groupBy,
        field: query.field ?? 'score',
        groups: [...buckets.entries()].map(([group, items]) => computeRow(group, items)),
      }
    }

    const buckets = new Map<
      string,
      Array<{ passed: boolean; counted: boolean; value: number | null }>
    >()
    for (const t of filteredTrials) {
      const cell = this.#cellsByKey.get(t.cell)
      const key =
        query.groupBy === 'variant'
          ? variantName(cell)
          : query.groupBy === 'agent'
            ? agentName(cell)
            : t.outcome
      const list = buckets.get(key) ?? []
      list.push({
        passed: t.outcome === 'pass',
        counted: t.outcome === 'pass' || t.outcome === 'fail',
        value: trialValue(t, query.field),
      })
      buckets.set(key, list)
    }

    return {
      groupBy: query.groupBy,
      field: query.field ?? null,
      groups: [...buckets.entries()].map(([group, items]) => computeRow(group, items)),
    }
  }
}
