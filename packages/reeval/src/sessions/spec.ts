// Optional telemetry spec loader and evaluator (`.reeval/specs.json` or `--spec <name|path>`).
// Incorporates ordered path-to-slice rules, commission vs omission wrong-validation separation,
// forbidden command checks, and oversized lazy-doc read guardrails.
import { existsSync, readFileSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import picomatch from 'picomatch'
import { z } from 'zod'
import { UsageError } from '../errors.ts'
import { parseCommandLine } from '../shell-commands.ts'
import { isGitCommitCommand, isValidationCommand, SESSIONS_SPECS_RELATIVE } from './paths.ts'
import type { NormalizedEvent, SessionRecord, SessionSpec } from './types.ts'

const sliceSchema = z.object({
  name: z.string().min(1),
  globs: z.array(z.string().min(1)).min(1),
  requiredCommands: z.array(z.string().min(1)).optional(),
  unnecessaryCommands: z.array(z.string().min(1)).optional(),
})

const specSchema = z.object({
  name: z.string().min(1),
  bundleGlobs: z.array(z.string().min(1)).optional(),
  slices: z.array(sliceSchema).optional(),
  forbiddenCommands: z.array(z.string().min(1)).optional(),
  thresholds: z
    .object({
      wrongValidationPct: z.number().min(0).max(100).optional(),
      oversizedReadTokens: z.number().int().positive().optional(),
      contextTokensDeltaPct: z.number().min(0).optional(),
    })
    .optional(),
})

const specsFileSchema = z.union([
  specSchema.transform((s) => [s]),
  z.object({ specs: z.array(specSchema).min(1) }).transform((f) => f.specs),
])

/** Loads specs from `.reeval/specs.json` (if present); returns `[]` when absent or malformed on hooks. */
export function loadRepoSpecs(repoRoot: string, strict = false): SessionSpec[] {
  const file = join(repoRoot, SESSIONS_SPECS_RELATIVE)
  if (!existsSync(file)) return []
  return parseSpecsFile(file, strict)
}

/** Loads a spec from an explicit path or by name from `.reeval/specs.json`. */
export function resolveSpec(repoRoot: string, specRef?: string): SessionSpec | null {
  if (!specRef) {
    const specs = loadRepoSpecs(repoRoot, true)
    return specs[0] ?? null
  }
  const asPath = isAbsolute(specRef) ? specRef : resolve(repoRoot, specRef)
  if (existsSync(asPath)) {
    const specs = parseSpecsFile(asPath, true)
    return specs[0] ?? null
  }
  const specs = loadRepoSpecs(repoRoot, true)
  const found = specs.find((s) => s.name === specRef)
  if (!found) {
    const names = specs.map((s) => s.name)
    throw new UsageError(
      names.length
        ? `No spec named "${specRef}" in ${SESSIONS_SPECS_RELATIVE} (available: ${names.join(', ')})`
        : `No spec file at "${specRef}" and no ${SESSIONS_SPECS_RELATIVE} found`,
    )
  }
  return found
}

function parseSpecsFile(file: string, strict: boolean): SessionSpec[] {
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8'))
    const parsed = specsFileSchema.safeParse(raw)
    if (!parsed.success) {
      if (!strict) return []
      const issue = parsed.error.issues[0]
      throw new UsageError(
        `Invalid session spec in ${file}: ${issue?.path.join('.') || 'root'} ${issue?.message ?? ''}`.trim(),
      )
    }
    return parsed.data
  } catch (error) {
    if (!strict) return []
    if (error instanceof UsageError) throw error
    throw new UsageError(
      `Failed to read session spec ${file}: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
}

/**
 * Matches a configured command pattern against a shell command line.
 * Supports either exact program/arg prefix matching across shell segments (`yarn lint:js`)
 * or a `/regex/` literal string.
 */
export function matchesCommandPattern(commandLine: string, pattern: string): boolean {
  if (pattern.startsWith('/') && pattern.lastIndexOf('/') > 0) {
    const last = pattern.lastIndexOf('/')
    const body = pattern.slice(1, last)
    const flags = pattern.slice(last + 1)
    try {
      return new RegExp(body, flags).test(commandLine)
    } catch {
      return false
    }
  }
  const wanted = pattern.trim().split(/\s+/).filter(Boolean)
  if (!wanted.length) return false
  const segments = parseCommandLine(commandLine)
  for (const seg of segments) {
    const tokens = [seg.program, ...seg.args]
    if (matchesTokens(tokens, wanted)) return true
  }
  // Fallback for patterns that include paths like `./gradlew ktlintFormat`.
  const normalized = commandLine.replace(/\s+/g, ' ').trim()
  return normalized.includes(pattern.trim())
}

function matchesTokens(tokens: readonly string[], wanted: readonly string[]): boolean {
  if (tokens.length < wanted.length) return false
  // Allow `yarn run <script>` or `pnpm run <script>` to match `yarn <script>`.
  const compact =
    (tokens[0] === 'npm' || tokens[0] === 'pnpm' || tokens[0] === 'yarn' || tokens[0] === 'bun') &&
    tokens[1] === 'run'
      ? [tokens[0], ...tokens.slice(2)]
      : tokens
  for (const candidate of [tokens, compact]) {
    if (candidate.length < wanted.length) continue
    let ok = true
    for (let i = 0; i < wanted.length; i++) {
      const w = wanted[i] as string
      const c = candidate[i] as string
      if (w === '*') continue
      if (c !== w) {
        ok = false
        break
      }
    }
    if (ok) return true
  }
  return false
}

export type SessionSpecVerdict = {
  sessionId: string
  harness: SessionRecord['harness']
  slice: string
  commissionErrors: string[]
  omissionErrors: string[]
  forbiddenHits: string[]
  /** True when omission checks were scored (session ran a validation command or `git commit`). */
  omissionEligible: boolean
  wrongValidation: boolean
  bundleFilesRead: number
  bundleTokensRead: number
  maxSingleReadTokens: number
}

export type SpecEvaluationSummary = {
  specName: string
  sessionsEvaluated: number
  commissionErrorCount: number
  omissionEligibleCount: number
  omissionErrorCount: number
  wrongValidationCount: number
  wrongValidationPct: number
  byHarness: Record<
    string,
    {
      sessions: number
      commissionErrors: number
      omissionErrors: number
      wrongValidationPct: number
      medianBundleTokensRead: number
    }
  >
  bySlice: Record<
    string,
    {
      sessions: number
      commissionErrors: number
      omissionErrors: number
      wrongValidationPct: number
    }
  >
  verdicts: SessionSpecVerdict[]
  remarks: string[]
}

const DEFAULT_OVERSIZED_READ_TOKENS = 15_000

function median(values: readonly number[]): number {
  if (!values.length) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 0
    ? Math.round(((sorted[mid - 1] as number) + (sorted[mid] as number)) / 2)
    : (sorted[mid] as number)
}

/** Classifies a session's edited paths into the first matching slice in precedence order. */
export function classifySessionSlice(editedPaths: readonly string[], spec: SessionSpec): string {
  if (!editedPaths.length) return 'read-only'
  for (const slice of spec.slices ?? []) {
    const matchers = slice.globs.map((g) => picomatch(g, { dot: true }))
    if (editedPaths.some((p) => matchers.some((m) => m(p)))) {
      return slice.name
    }
  }
  return 'unclassified'
}

/** Evaluates one session against `spec`, splitting commission errors from gated omission errors. */
export function evaluateSessionAgainstSpec(
  session: SessionRecord,
  events: readonly NormalizedEvent[],
  spec: SessionSpec,
): SessionSpecVerdict {
  const editedPaths = [
    ...new Set(events.filter((e) => e.type === 'file_edit' && e.path).map((e) => e.path as string)),
  ]
  const sliceName = classifySessionSlice(editedPaths, spec)
  const slice = (spec.slices ?? []).find((s) => s.name === sliceName)

  const commands = events
    .filter((e) => e.type === 'shell_exec' && e.command)
    .map((e) => e.command as string)

  const commissionErrors: string[] = []
  const forbiddenHits: string[] = []

  for (const pattern of slice?.unnecessaryCommands ?? []) {
    if (commands.some((cmd) => matchesCommandPattern(cmd, pattern))) {
      commissionErrors.push(`unnecessary:${pattern}`)
    }
  }

  for (const pattern of spec.forbiddenCommands ?? []) {
    if (commands.some((cmd) => matchesCommandPattern(cmd, pattern))) {
      forbiddenHits.push(pattern)
      commissionErrors.push(`forbidden:${pattern}`)
    }
  }

  // Omission checks apply only when the session reached a validation step or `git commit`,
  // avoiding false alarms on paused or exploratory sessions.
  const omissionEligible =
    editedPaths.length > 0 &&
    commands.some((cmd) => isValidationCommand(cmd) || isGitCommitCommand(cmd))

  const omissionErrors: string[] = []
  if (omissionEligible) {
    for (const pattern of slice?.requiredCommands ?? []) {
      if (!commands.some((cmd) => matchesCommandPattern(cmd, pattern))) {
        omissionErrors.push(`skipped:${pattern}`)
      }
    }
  }

  const bundleMatchers = (spec.bundleGlobs ?? []).map((g) => picomatch(g, { dot: true }))
  const bundleReadFiles = new Set<string>()
  let bundleTokensRead = 0
  let maxSingleReadTokens = 0
  for (const e of events) {
    if (e.type !== 'file_read' || !e.path) continue
    const isBundle =
      e.isLazyDoc || (bundleMatchers.length > 0 && bundleMatchers.some((m) => m(e.path as string)))
    if (!isBundle) continue
    bundleReadFiles.add(e.path)
    const tok = e.estTokens ?? 0
    bundleTokensRead += tok
    if (tok > maxSingleReadTokens) maxSingleReadTokens = tok
  }

  return {
    sessionId: session.sessionId,
    harness: session.harness,
    slice: sliceName,
    commissionErrors,
    omissionErrors,
    forbiddenHits,
    omissionEligible,
    wrongValidation: commissionErrors.length > 0 || omissionErrors.length > 0,
    bundleFilesRead: bundleReadFiles.size,
    bundleTokensRead,
    maxSingleReadTokens,
  }
}

/** Evaluates a set of sessions against `spec` and produces rollups and threshold remarks. */
export function evaluateSpec(
  sessions: readonly SessionRecord[],
  eventsBySession: ReadonlyMap<string, readonly NormalizedEvent[]>,
  spec: SessionSpec,
): SpecEvaluationSummary {
  const verdicts = sessions.map((s) =>
    evaluateSessionAgainstSpec(s, eventsBySession.get(s.sessionId) ?? [], spec),
  )

  const commissionErrorCount = verdicts.filter((v) => v.commissionErrors.length > 0).length
  const omissionEligibleCount = verdicts.filter((v) => v.omissionEligible).length
  const omissionErrorCount = verdicts.filter((v) => v.omissionErrors.length > 0).length
  const wrongValidationCount = verdicts.filter((v) => v.wrongValidation).length
  const wrongValidationPct = verdicts.length
    ? Math.round((wrongValidationCount / verdicts.length) * 1000) / 10
    : 0

  const byHarness: SpecEvaluationSummary['byHarness'] = {}
  for (const v of verdicts) {
    let bucket = byHarness[v.harness]
    if (!bucket) {
      bucket = {
        sessions: 0,
        commissionErrors: 0,
        omissionErrors: 0,
        wrongValidationPct: 0,
        medianBundleTokensRead: 0,
      }
      byHarness[v.harness] = bucket
    }
    bucket.sessions++
    if (v.commissionErrors.length > 0) bucket.commissionErrors++
    if (v.omissionErrors.length > 0) bucket.omissionErrors++
  }
  for (const [harness, bucket] of Object.entries(byHarness)) {
    const mine = verdicts.filter((v) => v.harness === harness)
    const wrong = mine.filter((v) => v.wrongValidation).length
    bucket.wrongValidationPct = mine.length ? Math.round((wrong / mine.length) * 1000) / 10 : 0
    bucket.medianBundleTokensRead = median(mine.map((v) => v.bundleTokensRead))
  }

  const bySlice: SpecEvaluationSummary['bySlice'] = {}
  for (const v of verdicts) {
    let bucket = bySlice[v.slice]
    if (!bucket) {
      bucket = {
        sessions: 0,
        commissionErrors: 0,
        omissionErrors: 0,
        wrongValidationPct: 0,
      }
      bySlice[v.slice] = bucket
    }
    bucket.sessions++
    if (v.commissionErrors.length > 0) bucket.commissionErrors++
    if (v.omissionErrors.length > 0) bucket.omissionErrors++
  }
  for (const [slice, bucket] of Object.entries(bySlice)) {
    const mine = verdicts.filter((v) => v.slice === slice)
    const wrong = mine.filter((v) => v.wrongValidation).length
    bucket.wrongValidationPct = mine.length ? Math.round((wrong / mine.length) * 1000) / 10 : 0
  }

  const remarks: string[] = []
  const wvThreshold = spec.thresholds?.wrongValidationPct
  if (wvThreshold !== undefined && wrongValidationPct >= wvThreshold && verdicts.length > 0) {
    remarks.push(
      `wrong-validation rate ${wrongValidationPct}% (${wrongValidationCount}/${verdicts.length}) exceeds threshold ${wvThreshold}%`,
    )
  }
  const oversizedLimit = spec.thresholds?.oversizedReadTokens ?? DEFAULT_OVERSIZED_READ_TOKENS
  const oversized = verdicts.filter((v) => v.maxSingleReadTokens >= oversizedLimit)
  if (oversized.length > 0) {
    const worst = Math.max(...oversized.map((v) => v.maxSingleReadTokens))
    remarks.push(
      `${oversized.length} session${oversized.length === 1 ? '' : 's'} had an oversized lazy doc read (max ~${worst.toLocaleString('en-US')} tokens, limit ${oversizedLimit.toLocaleString('en-US')})`,
    )
  }
  const forbiddenSessions = verdicts.filter((v) => v.forbiddenHits.length > 0)
  if (forbiddenSessions.length > 0) {
    const names = [...new Set(forbiddenSessions.flatMap((v) => v.forbiddenHits))]
    remarks.push(
      `forbidden commands ran in ${forbiddenSessions.length} session${forbiddenSessions.length === 1 ? '' : 's'}: ${names.join(', ')}`,
    )
  }

  return {
    specName: spec.name,
    sessionsEvaluated: verdicts.length,
    commissionErrorCount,
    omissionEligibleCount,
    omissionErrorCount,
    wrongValidationCount,
    wrongValidationPct,
    byHarness,
    bySlice,
    verdicts,
    remarks,
  }
}
