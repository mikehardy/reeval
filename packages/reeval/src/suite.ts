// Named suites (`defineSuite`) and their selection matching (`files`, `tags`, `evals`).
import picomatch from 'picomatch'
import { UsageError } from './errors.ts'
import type { SerializedEvalMatcher, Suite, SuiteSpec } from './types.ts'

const SUITE_NAME = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/

const SUITE_SPEC_KEYS = new Set([
  'files',
  'tags',
  'evals',
  'trials',
  'maxTrials',
  'compare',
  'agents',
  'budget',
  'record',
  'history',
  'graders',
  'gate',
  'oracle',
])

const INFRA_SUITE_KEYS = new Set([
  'defaults',
  'limit',
  'provider',
  'cloud',
  'gateway',
  'judge',
  'sandbox',
  'environment',
  'environments',
  'traits',
  'concurrency',
  'egress',
  'secrets',
  'explain',
])

/**
 * Define a named suite for `defineConfig({ suites: [...] })`. Suites control what evals run
 * (`files`, `tags`, `evals`) and how strictly (`trials`, `maxTrials`, `compare`, `agents`,
 * `budget`, `record`, `history`, `graders`, `gate`).
 */
export function defineSuite(name: string, spec: SuiteSpec): Suite {
  if (typeof name !== 'string' || !SUITE_NAME.test(name)) {
    throw new UsageError(
      `defineSuite() needs a name of letters, digits, ".", "_" or "-" (got ${JSON.stringify(name)})`,
    )
  }
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
    throw new UsageError(`defineSuite(${JSON.stringify(name)}) needs an options object`)
  }
  for (const key of Object.keys(spec)) {
    if (SUITE_SPEC_KEYS.has(key)) continue
    if (INFRA_SUITE_KEYS.has(key)) {
      throw new UsageError(
        `"${key}" can't be set in defineSuite(${JSON.stringify(name)}): suites hold selection and strictness only. Move "${key}" to defineConfig() or CLI flags.`,
      )
    }
    throw new UsageError(
      `Unknown option "${key}" in defineSuite(${JSON.stringify(name)}). Use ${[...SUITE_SPEC_KEYS].join(', ')}.`,
    )
  }
  return Object.freeze({ kind: 'suite' as const, name, ...spec })
}

/**
 * Test whether a relative eval file path (posix) matches a suite's `files` globs.
 * Empty or omitted `files` matches every file.
 */
export function suiteMatchesFile(file: string, files: readonly string[] | undefined): boolean {
  if (!files?.length) return true
  const normalized = file.replaceAll('\\', '/').replace(/^\.\//, '')
  const hasPositive = files.some((raw) => !raw.startsWith('!'))
  let matched = !hasPositive
  for (const raw of files) {
    const neg = raw.startsWith('!')
    const pattern = (neg ? raw.slice(1) : raw).replaceAll('\\', '/').replace(/^\.\//, '')
    const m = picomatch(pattern, { dot: true })
    if (m(normalized)) matched = !neg
  }
  return matched
}

/**
 * Test whether an eval name matches a suite's `evals` filter (exact name, glob, or `RegExp`).
 * Empty or omitted `evals` matches every eval.
 */
export function suiteMatchesEvalName(
  name: string,
  evals: ReadonlyArray<string | RegExp | SerializedEvalMatcher> | undefined,
): boolean {
  if (!evals?.length) return true
  for (const entry of evals) {
    if (entry instanceof RegExp) {
      if (entry.test(name)) return true
    } else if (typeof entry === 'string') {
      if (entry === name || picomatch(entry, { dot: true })(name)) return true
    } else if (new RegExp(entry.regexp, entry.flags).test(name)) {
      return true
    }
  }
  return false
}
