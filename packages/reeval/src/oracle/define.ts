import { dirname, isAbsolute } from 'node:path'
import { got, ORACLE_NAME } from '../contract/shared.ts'
import { parseDuration } from '../duration.ts'
import { callerFile, DefinitionError } from '../environment.ts'
import { UsageError } from '../errors.ts'
import { canonicalJson } from '../eval-source.ts'
import { graderDef } from '../grade/define.ts'
import { functionDigest } from '../grade/digest.ts'
import { sha256 } from '../ids.ts'
import { isObjectLike } from '../object.ts'
import type { Duration } from '../types.ts'
import type { Oracle, OracleCellMeta, OracleExpectData, OracleSpec, OracleTurnFn } from './types.ts'

export const ORACLE = Symbol.for('reeval.oracle')

export { ORACLE_NAME }

const ORACLE_KEYS = ['onTurn', 'expect', 'timeout']

/** Internal definition stored behind an `Oracle` value. */
export type OracleDef = {
  name: string
  baseDir: string
  onTurn: OracleTurnFn<unknown>
  expect: OracleExpectData
  timeoutMs?: number
  digest: string
}

/** Extracts an `OracleDef` from a `defineOracle()` value, or undefined for anything else. */
export function oracleDef(value: unknown): OracleDef | undefined {
  return isObjectLike(value) && ORACLE in value ? (value[ORACLE] as OracleDef) : undefined
}

/** Plain metadata of an oracle for planning and run records. */
export function oracleMeta(def: OracleDef): OracleCellMeta {
  return { name: def.name, digest: def.digest, expect: def.expect }
}

/**
 * Defines a deterministic reference solution or canary for an eval's `oracles` list.
 * Runs only under `reeval run --oracle` (or a suite with `oracle` set), never in ordinary runs.
 */
export function defineOracle<T = never>(
  name: string,
  spec: OracleSpec<T>,
): Oracle<[T] extends [never] ? unknown : T> {
  checkOracleName(name, 'defineOracle')
  const where = `defineOracle("${name}")`
  if (!isObjectLike(spec) || Array.isArray(spec)) {
    throw new DefinitionError(`${where} spec must be an object (got ${got(spec)})`)
  }
  const extra = Object.keys(spec).filter((k) => !ORACLE_KEYS.includes(k))
  if (extra.length) {
    throw new DefinitionError(
      `Unknown key "${extra[0]}" in ${where}. Use ${ORACLE_KEYS.join(', ')}.`,
    )
  }
  if (typeof spec.onTurn !== 'function') {
    throw new DefinitionError(`onTurn in ${where} must be a function (got ${got(spec.onTurn)})`)
  }
  const file = callerFile()
  const baseDir = file ? dirname(file) : process.cwd()
  const expect = expectOf(spec.expect, where)
  const timeoutMs = timeoutOf(spec.timeout, where)
  const onTurn = spec.onTurn as OracleTurnFn<unknown>
  const onTurnDigest = functionDigest(onTurn as () => unknown, file, `onTurn in ${where}`)
  const digest = sha256(
    canonicalJson({
      onTurn: onTurnDigest,
      expect,
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    }),
  )
  const def: OracleDef = {
    name,
    baseDir,
    onTurn,
    expect,
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    digest,
  }
  const oracle: Oracle<[T] extends [never] ? unknown : T> = {
    name: def.name,
    expect: def.expect,
  }
  Object.defineProperty(oracle, ORACLE, { value: def })
  return Object.freeze(oracle)
}

/** Validates an eval's `oracles` list, refusing non-oracles and duplicate names. */
export function oracleList(value: unknown, where: string): OracleDef[] {
  if (!Array.isArray(value)) {
    throw new UsageError(
      `oracles in ${where} must be a list of oracles from defineOracle() (got ${got(value)})`,
    )
  }
  const out: OracleDef[] = []
  const seen = new Set<string>()
  for (const [i, item] of value.entries()) {
    const def = oracleDef(item)
    if (!def) {
      throw new UsageError(
        `oracles[${i}] in ${where} must come from defineOracle() (got ${got(item)})`,
      )
    }
    if (seen.has(def.name)) {
      throw new UsageError(
        `oracles in ${where} declares "${def.name}" twice. Each oracle needs its own name.`,
      )
    }
    seen.add(def.name)
    out.push(def)
  }
  return out
}

export function checkOracleName(name: unknown, where: string): void {
  if (typeof name !== 'string' || !ORACLE_NAME.test(name)) {
    throw new DefinitionError(
      `${where} name must be 1–80 letters, digits, ".", "_" or "-", starting with a letter or digit (got ${got(name)})`,
    )
  }
}

export function checkOraclePath(path: string, where: string): void {
  const rest = typeof path === 'string' && path.startsWith('~/') ? path.slice(2) : path
  if (
    typeof path !== 'string' ||
    !path ||
    !rest ||
    path.includes('\\') ||
    path.includes('\0') ||
    /^[a-zA-Z]:/.test(path) ||
    /^[a-zA-Z]:/.test(rest) ||
    path === '~' ||
    (path.startsWith('~') && !path.startsWith('~/')) ||
    isAbsolute(path) ||
    isAbsolute(rest) ||
    rest.split('/').some((part) => part === '..')
  ) {
    throw new Error(
      `file path ${JSON.stringify(path)} in ${where} must be relative to the workspace or ~/…, with forward slashes and no ..`,
    )
  }
}

function expectOf(value: unknown, where: string): OracleExpectData {
  if (value === undefined || value === 'pass') return 'pass'
  const usage = `expect in ${where} must be 'pass' or { fail: [grader, ...] } (got ${got(value)})`
  if (!isObjectLike(value) || Array.isArray(value)) throw new DefinitionError(usage)
  const extra = Object.keys(value).filter((k) => k !== 'fail')
  if (extra.length) {
    throw new DefinitionError(
      `Unknown key "${extra[0]}" in expect of ${where}. Use 'pass' or { fail: [grader, ...] }.`,
    )
  }
  const fail = value.fail
  if (!Array.isArray(fail) || fail.length === 0) {
    throw new DefinitionError(
      `expect.fail in ${where} must be a non-empty list of graders (got ${got(fail)})`,
    )
  }
  const names: string[] = []
  for (const [i, item] of fail.entries()) {
    const def = graderDef(item)
    const name = def ? def.name : typeof item === 'string' && item.trim() ? item : undefined
    if (!name) {
      throw new DefinitionError(
        `expect.fail[${i}] in ${where} must be a grader from defineGrader() or a grader name (got ${got(item)})`,
      )
    }
    if (!names.includes(name)) names.push(name)
  }
  return { fail: names }
}

function timeoutOf(value: unknown, where: string): number | undefined {
  if (value === undefined) return undefined
  try {
    return parseDuration(value as Duration)
  } catch (error) {
    throw new DefinitionError(`timeout in ${where}: ${(error as Error).message}`)
  }
}
