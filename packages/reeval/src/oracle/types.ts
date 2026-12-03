import type { Grader } from '../grade/types.ts'
import type { Case, DirectoryOptions, Duration, ExecResult, HostFile } from '../types.ts'

type OracleFailExpect = { readonly fail: readonly (Grader<never> | string)[] }

/**
 * What an oracle expects: `'pass'` for a reference solution, or `{ fail }` naming the graders
 * that must catch a canary.
 */
export type OracleExpect = 'pass' | OracleFailExpect

/** Serialized `expect` stored on plan metadata and run records. */
export type OracleExpectData = 'pass' | { fail: string[] }

/** Metadata about an oracle recorded on its cell (`cell.oracle`). */
export type OracleCellMeta = {
  /** The oracle's name from `defineOracle(name, ...)`. */
  name: string
  /** Content digest of the oracle's `onTurn`, `expect`, and `timeout`. */
  digest: string
  /** What the oracle expects: `'pass'` for a reference, `{ fail }` for a canary. */
  expect: OracleExpectData
}

/** Per-trial oracle verification outcome recorded on `trial.oracleCheck`. */
export type OracleCheckRecord = {
  /** What the oracle expected (`'pass'` or `{ fail }`). */
  expect: OracleExpectData
  /** Whether the trial matched its `expect`. */
  passed: boolean
  /** Named graders in `expect.fail` that failed (< 1 or errored) and caught the canary. */
  caughtBy?: string[]
  /** Named graders in `expect.fail` that scored 1 when expected to catch the canary. */
  missedBy?: string[]
  /** Non-fatal warnings, such as a judge grader scoring < 1 on a passing reference. */
  warnings?: string[]
}

/**
 * Context passed to an oracle's `onTurn(c)` on every `c.send()`.
 * Every file and command operation runs inside the trial's own sandbox as the agent would.
 */
export type OracleContext<T = never> = {
  /** This turn's prompt, as passed to `c.send(prompt)`. */
  readonly prompt: string
  /** 1-based turn number: 1 for the first `c.send()`. */
  readonly turn: number
  /** Run a shell command in the trial's sandbox as the agent would. */
  exec(command: string): Promise<ExecResult>
  /** Read a file from the trial's sandbox; returns null if the file does not exist. */
  readFile(path: string): Promise<string | null>
  /** Write a file into the trial's sandbox (workspace-relative or `~/`). */
  writeFile(path: string, contents: string | Uint8Array | HostFile): Promise<void>
  /** Write multiple files into the trial's sandbox (workspace-relative or `~/`). */
  writeFiles(files: Record<string, string | Uint8Array | HostFile>): Promise<void>
  /** A host file, relative to the file that defines the oracle (or an absolute path or `URL`). */
  file(path: string | URL): HostFile
  /** Every file in a host directory, as `writeFiles` entries, relative to the file that defines the oracle. */
  directory(path: string | URL, options?: DirectoryOptions): Record<string, HostFile>
} & ([T] extends [never] ? object : { readonly case: Case<T> })

/** Function run on every `c.send()` turn; must return that turn's reply string. */
export type OracleTurnFn<T = never> = (c: OracleContext<T>) => string | Promise<string>

/** Spec accepted by `defineOracle(name, spec)`. */
export type OracleSpec<T = never> = {
  /** `'pass'` (default) or `{ fail: [grader, ...] }` for a canary. */
  expect?: OracleExpect
  /** Per-turn timeout; defaults to the eval's `timeout`. */
  timeout?: Duration
  /** Runs on every `c.send()` inside the trial's sandbox and returns that turn's reply string. */
  onTurn: OracleTurnFn<T>
}

declare const oracleCaseType: unique symbol

/** An oracle for an eval's `oracles` list, created by `defineOracle`. */
export type Oracle<T = unknown> = {
  readonly name: string
  readonly expect: OracleExpectData
  /** Only for type checking: the cases the oracle can read. */
  readonly [oracleCaseType]?: (item: Case<T>) => void
}
