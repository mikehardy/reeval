// The options cascade shared by the config, profiles, groups and evals, and the cells it expands to.

import { createHash } from 'node:crypto'
import { z } from 'zod'
import { opencodeModelError } from './agent.ts'
import { pairFactors } from './compare/pairs.ts'
import { mergeQuestion, withQuestionDefaults } from './compare/state.ts'
import { compareProblem } from './contract/compare.ts'
import { sandboxProblem } from './contract/docker.ts'
import { harnessProblem } from './contract/harness.ts'
import { judgeProblem } from './contract/judge.ts'
import { gateProblem, minScoreProblem, snapshotProblem } from './contract/plain.ts'
import {
  isEvaluationModel,
  questionOptionsProblem,
  questionsProblem,
} from './contract/questions.ts'
import { closest } from './contract/shared.ts'
import { parseDuration } from './duration.ts'
import { autoHosts, layerEgress, ownEgressLabel, plannedEgress } from './egress.ts'
import {
  type AppliedEnvironment,
  applied,
  checkEgress,
  checkEnv,
  environmentDataProblem,
  isEnvironment,
  isMovingRef,
  type PlainCredentialEnv,
  type PlainCredentialHeader,
  plainCredentialEnv,
  plainCredentialHeaders,
  plannedSecrets,
  sameWorkspaceOnly,
  sandboxId,
  sandboxOf,
  traitsOf,
  type UnbrokeredSecret,
  unbrokeredSecrets,
  workspaceLabel,
  workspaceOf,
} from './environment.ts'
import { UsageError } from './errors.ts'
import { gatesLabel, normalizeGateList, resolveEvalGates } from './gate.ts'
import type { VertexSettings } from './gateway/vertex.ts'
import { HARNESS_EXAMPLE, isAgentKind } from './harness/agents.ts'
import { harnessEffort } from './harness/effort.ts'
import { mergeJudge } from './judge/state-options.ts'
import { isObjectLike } from './object.ts'
import { isPlaceholder } from './redact.ts'
import { idPart } from './sandbox/id-part.ts'
import {
  capabilitiesOf,
  isSandboxKind,
  maxConcurrentProblem,
  sandboxHelpers,
  sandboxKind,
} from './sandbox/kinds.ts'
import { COMPARE_TRIALS } from './stats.ts'
import type {
  Agent,
  AgentEdit,
  CaptureOptions,
  Cell,
  Duration,
  Egress,
  Environment,
  EnvironmentEdit,
  EnvironmentOption,
  EnvVars,
  EvalOptions,
  EvalPlan,
  GateOption,
  HarnessOptions,
  JudgeOptions,
  PairFactor,
  PinnableKey,
  PlannedEgress,
  PlannedQuestion,
  ProviderDescriptor,
  Question,
  QuestionOptions,
  QuestionStateOptions,
  ResolvedGate,
  ResolvedSnapshot,
  ResolvedSuite,
  Revision,
  SandboxDescriptor,
  SandboxWarning,
  SnapshotOption,
  Trials,
} from './types.ts'

/** Every eval/group option key `checkOptions` accepts. The feature matrix holds each to an inventory entry. */
export const EVAL_OPTION_KEYS = [
  'agents',
  'sandbox',
  'environment',
  'compare',
  'trials',
  'minScore',
  'gate',
  'env',
  'egress',
  'judge',
  'capture',
  'question',
  'questions',
  'timeout',
  'snapshot',
  'tags',
  'revision',
  'pin',
] as const

/** Options of one eval with cases, read before the cascade. */
export const CASE_OPTION_KEYS = ['cases', 'where'] as const

const KNOWN: string[] = [...EVAL_OPTION_KEYS]
const SUGGEST: Record<string, string> = {
  harness: 'agents',
  harnesses: 'agents',
  agent: 'agents',
  sandboxes: 'sandbox',
  environments: 'environment',
  baseline: 'compare',
  control: 'compare',
  variants: 'compare',
  runs: 'trials',
  repeat: 'trials',
  repeats: 'trials',
  iterations: 'trials',
  attempts: 'trials',
  tries: 'trials',
  bestOf: 'trials',
  secrets: 'env',
  vars: 'env',
  network: 'egress',
  networkPolicy: 'egress',
  tag: 'tags',
  version: 'revision',
  rev: 'revision',
  pins: 'pin',
  workspace: 'snapshot',
  snapshots: 'snapshot',
  threshold: 'minScore',
  target: 'gate',
}

/**
 * `snapshot` over the levels above: the shorthand sets `when`, the object sets the fields it
 * names, and `compress` carries through either.
 */
export function mergeSnapshot(
  outer: ResolvedSnapshot,
  inner: SnapshotOption | undefined,
): ResolvedSnapshot {
  if (inner === undefined) return outer
  if (typeof inner !== 'object') return { ...outer, when: inner }
  return { when: inner.when ?? outer.when, compress: inner.compress ?? outer.compress }
}

/** Throws unless `value` is a valid `gate` option (`Gate | Gate[] | false`). */
export function checkGate(value: unknown, where: string): void {
  const problem = gateProblem(value, where)
  if (problem) throw new UsageError(problem)
}

/** Throws unless `value` is a valid `minScore` (number from 0 to 1). */
export function checkMinScore(value: unknown, where: string): void {
  const problem = minScoreProblem(value, where)
  if (problem) throw new UsageError(problem)
}
const PINNABLE: PinnableKey[] = ['agents', 'trials', 'compare']

const ID = /^[A-Za-z0-9._:@+\-=[\]]+$/

const digest = (value: unknown) =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 8)

/** The shared options in a cell id: `[tools=bash+read]`, the others as a hash of their value. */
function optionsId(h: Agent): string {
  const o = h as Partial<HarnessOptions>
  const set = (list: readonly string[]) => [...new Set(list)].sort()
  return [
    ...(o.tools ? [`[tools=${set(o.tools).join('+')}]`] : []),
    ...(o.commands ? [`[commands=${digest(set(o.commands))}]`] : []),
    ...(['instructions', 'systemPrompt'] as const).flatMap((key) =>
      o[key] === undefined ? [] : [`[${key}=${digest(o[key])}]`],
    ),
  ].join('')
}

export function harnessId(h: Agent): string {
  if (h.id) return h.id
  const effort = harnessEffort(h)
  const effortPart = effort ? `[effort=${idPart(effort)}]` : ''
  // The fake agent takes none of the shared options: its `tools` are its own scripted calls.
  if (h.harness === 'fake') return `fake${effortPart}`
  const suffix = `${effortPart}${optionsId(h)}`
  const base = h.model ? `${h.harness}:${idPart(h.model)}` : h.harness
  return `${base}${suffix}`
}

/** The provider a sandbox runs on: its kind, or `podman` for a Docker sandbox on Podman. */
export const sandboxProvider = (s: SandboxDescriptor): string => sandboxKind(s).provider(s)

export { sandboxId }

/** The planned trials' sandboxes by id, once each, or `fallback`'s when none is planned. */
export function plannedSandboxIds(
  planned: SandboxDescriptor[],
  fallback: SandboxDescriptor,
  provider?: ProviderDescriptor,
): string[] {
  const label = (s: SandboxDescriptor) =>
    provider && s.kind === provider.kind ? `${sandboxId(s)} on ${provider.kind}()` : sandboxId(s)
  const ids = new Set(planned.map(label))
  return ids.size ? [...ids] : [sandboxId(fallback)]
}

/** {@link plannedSandboxIds}, comma-separated. */
export const plannedSandboxes = (planned: SandboxDescriptor[], fallback: SandboxDescriptor) =>
  plannedSandboxIds(planned, fallback).join(', ')

export const cellKey = (harness: string, environment: string, sandbox: string) =>
  `${harness}/${environment}/${sandbox}`

const isHarness = (v: unknown): v is Agent =>
  isObjectLike(v) && (v.harness === 'fake' || isAgentKind(v.harness))

function checkMaxConcurrent(value: unknown, where: string): void {
  if (value === undefined || (typeof value === 'number' && Number.isInteger(value) && value >= 1)) {
    return
  }
  throw new UsageError(
    `${where} must be a whole number of at least 1 (got ${JSON.stringify(value)})`,
  )
}

const describe = (value: unknown) => {
  if (Array.isArray(value)) return `a list of ${value.length}`
  if (typeof value === 'object' && value !== null) {
    const keys = Object.keys(value)
    return keys.length ? `an object with ${keys.map((k) => `"${k}"`).join(', ')}` : 'an object'
  }
  return JSON.stringify(value) ?? String(value)
}

/** `compare: false` and `environment` beside `compare` are never legal options. */
export function refuseIllegalCompare(
  options: { environment?: unknown; compare?: unknown },
  where: string,
): void {
  if (options.compare === false) {
    throw new UsageError(
      `compare: false can't be set in ${where}. A suite turns compare off with compare: false, which runs the baseline and strips the variants. On a group or eval, omit compare or pass compare: { baseline, variants }.`,
    )
  }
  if (options.environment !== undefined && options.compare !== undefined) {
    const first = Array.isArray(options.environment) ? options.environment[0] : options.environment
    const name = isObjectLike(first) && typeof first.name === 'string' ? first.name : 'app'
    throw new UsageError(
      `${where} sets both environment and compare. With compare, the baseline is compare.baseline: move it there, as compare: { baseline: ${name}, variants: [...] }.`,
    )
  }
}

const isRevision = (value: unknown): value is Revision =>
  (typeof value === 'number' && Number.isSafeInteger(value)) ||
  (typeof value === 'string' && value.trim() !== '')

/** `trials: 3` or `trials: { bestOf: 5 }`, refused in the words of whichever it was meant to be. */
export function checkTrials(trials: unknown, where: string): void {
  if (typeof trials === 'number' && Number.isInteger(trials) && trials >= 1) return
  if (typeof trials === 'number') {
    throw new UsageError(
      `trials in ${where} must be a whole number of at least 1 (got ${JSON.stringify(trials)})`,
    )
  }
  if (!isObjectLike(trials)) {
    throw new UsageError(
      `trials in ${where} must be a whole number of at least 1, or { bestOf: n } (got ${JSON.stringify(trials)})`,
    )
  }
  const extra = Object.keys(trials).find((k) => k !== 'bestOf')
  if (extra !== undefined) {
    throw new UsageError(
      `trials in ${where} takes { bestOf: n } only (got the key "${extra}"), e.g. trials: { bestOf: 3 }`,
    )
  }
  const { bestOf } = trials
  if (!(Number.isInteger(bestOf) && (bestOf as number) >= 3 && (bestOf as number) % 2 === 1)) {
    throw new UsageError(
      `trials.bestOf in ${where} must be an odd whole number of 3 or more, so one side always has a majority, e.g. trials: { bestOf: 3 } (got ${JSON.stringify(bestOf)})`,
    )
  }
}

/** The most trials `trials` plans a cell, and its `bestOf` when it has one. */
export const trialsOf = (trials: Trials): { trials: number; bestOf?: number } =>
  typeof trials === 'number' ? { trials } : { trials: trials.bestOf, bestOf: trials.bestOf }

/** How many of a best-of cell's trials always run: the majority. */
export const majorityOf = (bestOf: number) => (bestOf + 1) / 2

/** Throws on keys that aren't options, and on values of the wrong shape, suggesting a fix. */
export function checkOptions(options: object, where: string, allowed = KNOWN): void {
  for (const key of Object.keys(options)) {
    if (allowed.includes(key)) continue
    const near = SUGGEST[key] ?? closest(key, allowed)
    const value = (options as Record<string, unknown>)[key]
    const hint =
      key === 'cases'
        ? ` ${key} belongs to one eval: defineEval({ cases: [...], task: async (c, item) => { … } }).`
        : key === 'where'
          ? ' where is an option of defineEval only, beside cases: defineEval({ cases: [...], where: ({ case, environment }) => …, task }).'
          : key === 'workspace' && typeof value !== 'boolean'
            ? " workspace is an environment's starting tree: defineEnvironment(name, { workspace: git(…) })."
            : near
              ? ` Did you mean "${near}"?`
              : ''
    throw new UsageError(`Unknown option "${key}" in ${where}.${hint}`)
  }
  const o = options as EvalOptions
  if (o.trials !== undefined) checkTrials(o.trials, where)
  if (o.minScore !== undefined) checkMinScore(o.minScore, where)
  if (o.gate !== undefined) checkGate(o.gate, where)
  if (
    o.tags !== undefined &&
    (!Array.isArray(o.tags) || o.tags.some((t) => typeof t !== 'string'))
  ) {
    throw new UsageError(
      `tags in ${where} must be a list of strings, e.g. tags: ['smoke'] (got ${JSON.stringify(o.tags)})`,
    )
  }
  if (o.revision !== undefined && !isRevision(o.revision)) {
    throw new UsageError(
      `revision in ${where} must be a whole number or a non-empty string, e.g. revision: 2 (got ${JSON.stringify(o.revision)})`,
    )
  }
  const snapshotIssue = snapshotProblem(o.snapshot, where)
  if (snapshotIssue) throw new UsageError(snapshotIssue)
  if (o.env !== undefined) checkEnv(o.env, where, UsageError)
  if (o.egress !== undefined) checkEgress(o.egress, where, UsageError)
  const judgeIssue = o.judge !== undefined && judgeProblem(o.judge, { at: 'options', where })
  if (judgeIssue) throw new UsageError(judgeIssue)
  if (o.sandbox !== undefined) {
    if (!isSandboxKind((o.sandbox as { kind?: unknown }).kind)) {
      throw new UsageError(
        `sandbox in ${where} must come from ${sandboxHelpers()} (got ${describe(o.sandbox)})`,
      )
    }
    const problem = sandboxProblem(o.sandbox)
    if (problem) throw new UsageError(`sandbox in ${where}: ${problem}`)
    const limit = maxConcurrentProblem(o.sandbox, where)
    if (limit) throw new UsageError(limit)
  }
  if (o.environment !== undefined) checkEnvironment(o.environment, where)
  const raw = options as { environment?: unknown; compare?: unknown }
  refuseIllegalCompare(raw, where)
  if (o.compare !== undefined) {
    const problem = compareProblem(o.compare, where, z.custom<Environment>(isEnvironment))
    if (problem) throw new UsageError(problem)
    const { baseline, variants } = o.compare
    for (const [label, env] of [
      ['compare.baseline', baseline],
      ...variants.map((v, i) => [`compare.variants[${i}]`, v] as const),
    ] as const) {
      const bad = env && environmentDataProblem(env, label, where)
      if (bad) throw new UsageError(bad)
    }
  }
  if (o.pin !== undefined) {
    const bad = Array.isArray(o.pin) ? o.pin.filter((k) => !PINNABLE.includes(k)) : [o.pin]
    if (bad.length) {
      throw new UsageError(
        `pin in ${where} lists agents, trials and/or compare (got ${bad.map((k) => JSON.stringify(k)).join(', ')})`,
      )
    }
  }
  if (o.capture !== undefined) checkCapture(o.capture, where)
  const questionIssue = o.question !== undefined && questionOptionsProblem(o.question, where)
  if (questionIssue) throw new UsageError(questionIssue)
  const questionsIssue = o.questions !== undefined && questionsProblem(o.questions, where)
  if (questionsIssue) throw new UsageError(questionsIssue)
}

const CAPTURE_KEYS = ['viewport', 'timeout', 'browser', 'model']
const CAPTURE_SHAPE = '{ viewport?, timeout?, browser?, model? }'
const CAPTURE_CALL_ONLY = new Set(['instructions', 'wait', 'name', 'path'])

/** Throws unless `capture` is a shallow-merge object with a viewport, timeout, browser and/or model. */
export function checkCapture(value: unknown, where: string): void {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new UsageError(`capture in ${where} is ${CAPTURE_SHAPE} (got ${JSON.stringify(value)})`)
  }
  const o = value as CaptureOptions & Record<string, unknown>
  if (o.instructions !== undefined) {
    throw new UsageError(
      `capture.instructions in ${where} can't be set: instructions go on the call, c.capture(port, { instructions }).`,
    )
  }
  const unknown = Object.keys(o).filter((k) => !CAPTURE_KEYS.includes(k))
  if (unknown.length) {
    const key = unknown[0] ?? ''
    if (key === 'use' || key === 'fake') {
      throw new UsageError(
        `Unknown capture key "${key}" in ${where}. Set capture.model; tests pass fakeInstructions from reeval/testing as instructions.`,
      )
    }
    if (CAPTURE_CALL_ONLY.has(key)) {
      throw new UsageError(
        `capture.${key} in ${where} can't be set: ${key} goes on the call, c.capture(port, { ${key} }). Use viewport, timeout, browser, model.`,
      )
    }
    throw new UsageError(
      `Unknown capture key "${key}" in ${where}. Use viewport, timeout, browser, model.`,
    )
  }
  if (o.viewport !== undefined) checkViewport(o.viewport, where)
  if (o.timeout !== undefined) parseDuration(o.timeout)
  if (o.browser !== undefined && typeof o.browser !== 'boolean') {
    throw new UsageError(
      `capture.browser in ${where} is true or false (got ${JSON.stringify(o.browser)})`,
    )
  }
  if (o.model !== undefined) checkCaptureModel(o.model, where)
}

function checkViewport(value: unknown, where: string): void {
  if (value === 'full-page') return
  if (!isObjectLike(value) || Array.isArray(value)) {
    throw new UsageError(
      `capture.viewport in ${where} is { width, height } or 'full-page' (got ${JSON.stringify(value)})`,
    )
  }
  const keys = Object.keys(value)
  if (keys.includes('fullPage')) {
    throw new UsageError(
      `capture.viewport in ${where} is { width, height } or 'full-page', not { height, fullPage }. Use viewport: 'full-page' for a tall shot.`,
    )
  }
  const isSize = (n: unknown) => typeof n === 'number' && Number.isInteger(n) && n > 0
  if (
    keys.some((k) => k !== 'width' && k !== 'height') ||
    !isSize(value.width) ||
    !isSize(value.height)
  ) {
    throw new UsageError(
      `capture.viewport in ${where} is { width, height } or 'full-page' (got ${JSON.stringify(value)})`,
    )
  }
}

function checkCaptureModel(value: unknown, where: string): void {
  if (typeof value !== 'string' || !value.includes('/')) {
    throw new UsageError(
      `capture.model in ${where} is a 'provider/model' string, e.g. 'google/gemini-3.8-flash' (got ${JSON.stringify(value)})`,
    )
  }
  if (isEvaluationModel(value)) {
    throw new UsageError(
      `capture.model "${value}" in ${where} is an evaluation model: it scores yes/no questions and can't drive a capture. Use a language model that accepts images, e.g. 'google/gemini-3.8-flash'.`,
    )
  }
}

/** Each environment `environment` names, as one, a list or an edit, comes from defineEnvironment. */
function checkEnvironment(value: EnvironmentOption, where: string): void {
  if (typeof value === 'function') return
  let list: unknown[]
  let label = 'environment'
  if (isEnvironmentEdit(value)) {
    if ('add' in value && 'only' in value) {
      throw new UsageError(
        `environment in ${where} takes { add } or { only }, not both. Use add to append to the inherited environments, only to keep some of them.`,
      )
    }
    if ('only' in value) {
      const names = [value.only].flat()
      if (!names.length || names.some((n) => typeof n !== 'string')) {
        throw new UsageError(
          `environment { only } in ${where} lists environment names, e.g. { only: ['app'] } (got ${describe(value.only)})`,
        )
      }
      return
    }
    list = [value.add].flat()
    label = 'environment.add'
  } else list = [value].flat()
  if (list.length === 0) {
    throw new UsageError(
      `${label} is an empty list in ${where}. Give at least one, or leave environment out.`,
    )
  }
  list.forEach((env, i) => {
    const at = Array.isArray(value) || label !== 'environment' ? `${label}[${i}]` : label
    if (!isEnvironment(env)) {
      throw new UsageError(
        `${at} in ${where} must come from defineEnvironment(…) (got ${describe(env)})`,
      )
    }
    const problem = environmentDataProblem(env, at, where)
    if (problem) throw new UsageError(problem)
  })
}

const isEnvironmentEdit = (v: unknown): v is EnvironmentEdit =>
  isObjectLike(v) && !Array.isArray(v) && !isEnvironment(v) && ('add' in v || 'only' in v)

function applyEnvironment(
  inherited: Environment[],
  value: EvalOptions['environment'],
  where: string,
): Environment[] {
  if (value === undefined) return inherited
  const next =
    typeof value === 'function'
      ? value(inherited)
      : isEnvironmentEdit(value)
        ? editEnvironment(inherited, value, where)
        : value
  const list = [next].flat()
  if (list.length === 0) {
    throw new UsageError(
      `environment is an empty list in ${where}. Give at least one, or leave environment out.`,
    )
  }
  if (typeof value === 'function') checkEnvironment(list, where)
  return list
}

/** `{ add }` appends to the inherited environments; `{ only }` keeps those with these names. */
function editEnvironment(
  inherited: Environment[],
  edit: EnvironmentEdit,
  where: string,
): Environment[] {
  if ('add' in edit) return [...inherited, ...[edit.add].flat()]
  const names = [edit.only].flat()
  const have = inherited.map((e) => e.name)
  const missing = names.filter((n) => !have.includes(n))
  if (missing.length) {
    throw new UsageError(
      `environment { only: ${missing.map((n) => JSON.stringify(n)).join(', ')} } in ${where} names no inherited environment (inherited: ${have.join(', ') || 'none'})`,
    )
  }
  return inherited.filter((e) => names.includes(e.name))
}

function applyHarness(inherited: Agent[], value: EvalOptions['agents'], where: string): Agent[] {
  if (value === undefined) return inherited
  const next =
    typeof value === 'function'
      ? value(inherited)
      : isHarnessEdit(value)
        ? editHarness(inherited, value, where)
        : value
  const list = Array.isArray(next) ? next : [next]
  if (list.length === 0) {
    throw new UsageError(
      `agents is an empty list in ${where}. Give at least one, e.g. agents: ${HARNESS_EXAMPLE}`,
    )
  }
  checkHarnesses(list, where)
  return list
}

const isHarnessEdit = (v: unknown): v is AgentEdit =>
  typeof v === 'object' &&
  v !== null &&
  !Array.isArray(v) &&
  !('harness' in v) &&
  ('add' in v || 'only' in v)

/** `{ add }` appends to the inherited agents; `{ only }` keeps those with these ids. */
function editHarness(inherited: Agent[], edit: AgentEdit, where: string): Agent[] {
  if ('add' in edit && 'only' in edit) {
    throw new UsageError(
      `agents in ${where} takes { add } or { only }, not both. Use add to append to the inherited agents, only to keep some of them.`,
    )
  }
  if ('add' in edit) return [...inherited, ...(Array.isArray(edit.add) ? edit.add : [edit.add])]
  const ids = Array.isArray(edit.only) ? edit.only : [edit.only]
  const have = inherited.map(harnessId)
  const missing = ids.filter((id) => typeof id !== 'string' || !have.includes(id))
  if (missing.length) {
    throw new UsageError(
      `agents { only: ${missing.map((id) => JSON.stringify(id)).join(', ')} } in ${where} names no inherited agent (inherited: ${have.join(', ')})`,
    )
  }
  return inherited.filter((h) => ids.includes(harnessId(h)))
}

/** Each agent is valid, with a valid `maxConcurrent` and `startTimeout`. */
export function checkHarnesses(list: unknown[], where: string): void {
  for (const item of list) {
    if (!isHarness(item)) {
      throw new UsageError(
        `agents in ${where} must be like ${HARNESS_EXAMPLE} (got ${describe(item)})`,
      )
    }
    if (item.harness === 'opencode') {
      const why = opencodeModelError(item.model)
      if (why) throw new UsageError(`opencode() in ${where}: ${why}`)
    }
    checkMaxConcurrent(item.maxConcurrent, `agents.maxConcurrent in ${where}`)
    const { startTimeout } = item
    if (startTimeout !== undefined) {
      try {
        parseDuration(startTimeout)
      } catch (error) {
        throw new UsageError(`agents.startTimeout in ${where}: ${(error as Error).message}`)
      }
    }
    const problem = harnessProblem(item)
    if (problem) throw new UsageError(`agents in ${where}: ${problem}`)
  }
}

function checkUnique(list: Agent[], where: string) {
  const seen = new Set<string>()
  for (const item of list) {
    const key = harnessId(item)
    if (!ID.test(key)) {
      throw new UsageError(
        `The agent id "${key}" in ${where} may only use letters, digits and . _ : @ + - [ ] =`,
      )
    }
    if (seen.has(key)) {
      throw new UsageError(
        `Two agents in ${where} resolve to the id "${key}". Give one an id, e.g. cursor({ model: '…', id: '…' })`,
      )
    }
    seen.add(key)
  }
}

export type Level = { options: EvalOptions; where: string }

export type NormalizedCompare = {
  baseline: Environment
  variants: Environment[]
  /** Agent ids; unset means every agent the eval runs. */
  agents?: string[]
  /** How many variants the eval asked for, before a suite's `compare: false`. */
  of: number
}

const plannedQuestions = (value: Question[]): PlannedQuestion[] =>
  value.map((q, i) => {
    const { question, model, across, choices, artifacts, ...rest } = q
    const state = Object.fromEntries(
      Object.entries(rest).filter(([, v]) => v !== undefined),
    ) as QuestionStateOptions
    return {
      n: i + 1,
      question,
      ...(model !== undefined ? { model } : {}),
      ...(across !== undefined ? { across } : {}),
      ...(choices ? { choices } : {}),
      state,
      ...(artifacts !== undefined ? { artifacts } : {}),
    }
  })

/** Whether the eval's matrix varies each factor a pairwise question can vary. */
const variesBy = (
  r: Pick<Resolved, 'compare' | 'agents' | 'environment'>,
): Record<PairFactor, boolean> => ({
  environment: r.compare ? r.compare.variants.length > 0 : r.environment.length > 1,
  agent: r.agents.length > 1,
})

const FACTOR_FIX: Record<PairFactor, (r: Pick<Resolved, 'agents'>, where: string) => string> = {
  environment: (_, where) =>
    `varies the environment (across: 'environment'), but ${where} runs one environment, so it has no pairs to ask. Run it in two or more, environment: [a, b], or compare: { baseline, variants: [...] }`,
  agent: (r, where) =>
    `varies the agent (across: 'agent'), but ${where} runs one agent (${r.agents.map(harnessId).join(', ')}), so it has no pairs to ask. Run it on two or more, agents: [a, b]`,
}

export type Resolved = {
  agents: Agent[]
  sandbox: SandboxDescriptor
  /** Each is its own cell beside each agent; empty runs one empty environment. Unused with `compare`. */
  environment: Environment[]
  compare: NormalizedCompare | undefined
  /** Trials per cell; with `bestOf`, the most a cell runs. */
  trials: number
  /** Set by `trials: { bestOf }`, which `trials` then equals. */
  bestOf: number | undefined
  /** Per-trial score threshold (0 to 1, default `1`). */
  minScore: number
  /** Eval-level gate option before suite resolution. */
  gate: GateOption | undefined
  /** Whether this eval's resolved gates can fail the run. */
  gated: boolean
  /** Resolved gates with provenance (`source: 'eval' | 'suite'`). */
  gates: ResolvedGate[]
  env: EnvVars
  /** From the config, under the environment; from groups and the eval, over it. */
  egress: { inherited?: Egress; own?: Egress }
  judge: JudgeOptions
  capture: CaptureOptions
  /** Defaults for every question; applied to the questions once the cascade ends. */
  question: QuestionOptions
  /** Asked after the trials; empty without any, or once a suite leaves nothing to pair. */
  questions: PlannedQuestion[]
  timeout: Duration | undefined
  snapshot: ResolvedSnapshot
  tags: string[]
  /** The innermost level's `revision`, if any sets one. */
  revision: Revision | undefined
  pin: PinnableKey[]
  /** Which level last set each option, e.g. `group("genkit")`; for the debug trace. */
  sources?: Partial<Record<keyof EvalOptions, string>>
}

function normalizeCompare(value: EvalOptions['compare']): NormalizedCompare | undefined {
  if (value === undefined) return undefined
  return {
    baseline: value.baseline,
    variants: value.variants,
    ...(value.agents
      ? { agents: value.agents.map((h) => (typeof h === 'string' ? h : harnessId(h))) }
      : {}),
    of: value.variants.length,
  }
}

/** Resolved but for `trials`, `minScore`, `gated` and `gates`, which finalize once cascade ends. */
export type Cascading = Omit<Resolved, 'trials' | 'minScore' | 'gated' | 'gates'> & {
  trials: number | undefined
  minScore: number | undefined
}

/**
 * Trials per cell when no level sets `trials`: a compare with variants runs `COMPARE_TRIALS` a side;
 * anything else runs once, two or more cases with a compare included, whose lift pairs cases.
 */
export const COMPARE_DEFAULT_TRIALS = COMPARE_TRIALS

function applyLevel(
  out: Cascading,
  options: EvalOptions,
  where: string,
  egress: 'inherited' | 'own' = 'own',
): void {
  for (const [key, value] of Object.entries(options)) {
    if (value !== undefined) out.sources = { ...out.sources, [key]: where }
  }
  if (options.egress !== undefined) {
    out.egress[egress] = layerEgress(out.egress[egress], options.egress)
  }
  out.agents = applyHarness(out.agents, options.agents, where)
  if (options.sandbox !== undefined) out.sandbox = options.sandbox
  out.environment = applyEnvironment(out.environment, options.environment, where)
  if (options.compare !== undefined) out.compare = normalizeCompare(options.compare)
  if (options.trials !== undefined) {
    const { trials, bestOf } = trialsOf(options.trials)
    out.trials = trials
    out.bestOf = bestOf
  }
  if (options.minScore !== undefined) out.minScore = options.minScore
  if (options.gate !== undefined) out.gate = options.gate
  if (options.timeout !== undefined) out.timeout = options.timeout
  out.snapshot = mergeSnapshot(out.snapshot, options.snapshot)
  if (options.revision !== undefined) out.revision = options.revision
  Object.assign(out.env, options.env)
  out.judge = mergeJudge(out.judge, options.judge)
  if (options.capture !== undefined) {
    const { viewport, ...rest } = options.capture
    out.capture = { ...out.capture, ...rest }
    if (viewport !== undefined) out.capture.viewport = viewport
  }
  out.question = mergeQuestion(out.question, options.question)
  if (options.questions !== undefined) out.questions = plannedQuestions(options.questions)
  for (const tag of options.tags ?? []) if (!out.tags.includes(tag)) out.tags.push(tag)
  for (const key of options.pin ?? []) if (!out.pin.includes(key)) out.pin.push(key)
}

export type ResolvedEval = {
  resolved: Resolved
  /** What a suite changed, for the plan's notes column. */
  notes: string[]
  /** Set when a suite leaves the eval nothing to run. */
  skip?: string
  /** The ids of the agents the eval runs on before a suite narrows them. */
  agents: string[]
}

/**
 * Config, then each enclosing group, then the eval; then the active suite (respecting `pin`);
 * then `--trials`.
 */
export function cascade(
  base: Cascading,
  levels: Level[],
  where: string,
  options: {
    suite?: ResolvedSuite | null
    trials?: number
    skipped?: boolean
    /** A case of an eval with `cases`, whose lift pools over the cases, not the trials. */
    pooled?: boolean
  } = {},
): ResolvedEval {
  const out: Cascading = {
    ...base,
    env: { ...base.env },
    egress: { ...base.egress },
    judge: { ...base.judge },
    capture: { ...base.capture },
    question: { ...base.question },
    questions: [...base.questions],
    environment: [...base.environment],
    tags: [...base.tags],
    pin: [...base.pin],
  }
  const { suite } = options
  const notes: string[] = []
  // An inherited compare runs its own baseline, so environment set under it would never run.
  let compareAt: string | undefined
  for (const { options: own, where: at } of levels) {
    if (compareAt && own.environment !== undefined) {
      throw new UsageError(
        `${at} sets environment, but ${compareAt} sets compare, which runs its baseline in their place. Set compare: { baseline, variants: [...] } on ${at} instead, or move ${at} out of ${compareAt}.`,
      )
    }
    applyLevel(out, own, at)
    if (own.compare !== undefined) compareAt = at
  }
  if (out.questions.length) {
    out.questions = out.questions.map((q) => withQuestionDefaults(q, out.question))
  }
  checkUnique(out.agents, where)
  if (!out.compare) {
    const names = out.environment.map((e) => e.name)
    const dupe = names.find((n, i) => names.indexOf(n) !== i)
    if (dupe) {
      throw new UsageError(
        `environment in ${where} lists two environments named ${dupe}. Give each its own name.`,
      )
    }
  }
  // A suite's descriptor agents may replace the eval's, which drops a question below rather than
  // refusing it.
  const ownAgents = levels.some((l) => l.options.agents !== undefined)
  const ownList = ownAgents ? out.agents : base.agents
  const authored = variesBy(out)
  // A skipped eval asks nothing, so a pairwise question it inherits needs no factor to vary.
  for (const q of options.skipped ? [] : out.questions) {
    for (const factor of pairFactors(q.across)) {
      if (authored[factor]) continue
      throw new UsageError(
        `questions "${q.question}" in ${where} ${FACTOR_FIX[factor](out, where)}, or leave out across to ask each trial on its own.`,
      )
    }
  }
  const ids = out.agents.map(harnessId)
  const scope = out.compare?.agents
  const missing = scope?.filter((id) => !ids.includes(id)) ?? []
  if (missing.length) {
    throw new UsageError(
      `compare.agents lists ${missing.join(', ')}, which ${where} doesn't run (it runs ${ids.join(', ')}).`,
    )
  }
  for (const v of out.compare?.variants ?? []) {
    if (v.name === out.compare?.baseline.name) {
      throw new UsageError(
        `compare in ${where} lists ${v.name}, which is the baseline. List only the other environments.`,
      )
    }
    const baseline = out.compare?.baseline
    const shared = baseline && sameWorkspaceOnly(baseline, v)
    if (baseline && shared) {
      const at = shared.ref ? `at ref "${shared.ref}"` : 'with no ref (the repository HEAD)'
      throw new UsageError(
        `compare in ${where} runs ${v.name} and ${baseline.name} on the same tree: past what they share, each sets only workspace, and both are git("${shared.repo}") ${at}${shared.path ? `, path "${shared.path}"` : ''}. A ref read from an unset variable is undefined, so check the variables the environments take their refs from, and give each environment its own ref.`,
      )
    }
  }
  const names = out.compare?.variants.map((v) => v.name) ?? []
  const dupe = names.find((n, i) => names.indexOf(n) !== i)
  if (dupe) {
    throw new UsageError(
      `compare in ${where} lists two variants named ${dupe}. Give each variant its own name.`,
    )
  }

  let skip: string | undefined
  let compareStripped = false
  const agentsBeforeSuite = out.agents.map(harnessId)
  if (suite) {
    const tag = `suite ${suite.name}`
    const pinned = (key: PinnableKey) => out.pin.includes(key)
    let comparedLeft = true
    if (suite.agents) {
      if (suite.agents.kind === 'descriptors') {
        if (ownAgents && pinned('agents')) {
          notes.push('agents pinned by the eval')
        } else {
          out.agents = [...suite.agents.agents]
          out.sources = { ...out.sources, agents: `suites.${suite.name}` }
          checkUnique(out.agents, where)
          if (ownAgents || out.agents.length !== ownList.length) {
            notes.push(`agents set by ${tag}`)
          }
          // Narrow compare.agents if the suite replaced agents and no compared agent remains.
          const compareScope = out.compare?.agents
          if (
            out.compare?.variants.length &&
            compareScope &&
            !out.agents.some((h) => compareScope.includes(harnessId(h)))
          ) {
            notes.push(`compare off: no compared agent left (${tag})`)
            out.compare = { ...out.compare, variants: [] }
            compareStripped = true
            comparedLeft = false
          }
        }
      } else if (!pinned('agents')) {
        const kept = out.agents.filter(
          (h) => suite.agents?.kind === 'ids' && suite.agents.ids.includes(harnessId(h)),
        )
        if (kept.length === 0) {
          skip = `no agent left: ${tag} allows ${suite.agents.ids.join(', ') || 'none'}`
        } else if (kept.length < out.agents.length) {
          notes.push(`agents ${out.agents.length} → ${kept.length} (${tag})`)
          out.agents = kept
          const compareScope = out.compare?.agents
          if (
            out.compare?.variants.length &&
            compareScope &&
            !kept.some((h) => compareScope.includes(harnessId(h)))
          ) {
            notes.push(`compare off: no compared agent left (${tag})`)
            out.compare = { ...out.compare, variants: [] }
            compareStripped = true
            comparedLeft = false
          }
        }
      }
    }
    if (out.compare && comparedLeft && suite.compare === false && !pinned('compare')) {
      notes.push(`compare off (${tag})`)
      out.compare = { ...out.compare, variants: [] }
      compareStripped = true
    }
    if (out.trials === undefined && suite.trials !== undefined && options.trials === undefined) {
      const { trials, bestOf } = trialsOf(suite.trials)
      out.trials = trials
      out.bestOf = bestOf
      out.sources = { ...out.sources, trials: `suites.${suite.name}` }
    }
    // After compare narrowing, so a compare the suite turned off defaults to 1 trial.
    defaultRuns(out, notes, options)
    // --trials replaces the trials outright, so suite.maxTrials doesn't cap it.
    if (
      suite.maxTrials !== undefined &&
      options.trials === undefined &&
      !pinned('trials') &&
      (out.trials ?? 1) > suite.maxTrials
    ) {
      const was = out.bestOf !== undefined ? `best of ${out.bestOf}` : String(out.trials)
      notes.push(`trials ${was} → ${suite.maxTrials} (${tag})`)
      out.trials = suite.maxTrials
      out.bestOf = undefined
      out.sources = { ...out.sources, trials: `suites.${suite.name}.maxTrials` }
    }
    const pins = out.pin.filter((k) =>
      k === 'compare'
        ? suite.compare === false && out.compare && comparedLeft
        : k === 'trials'
          ? suite.maxTrials !== undefined
          : suite.agents !== undefined && suite.agents.kind === 'ids',
    )
    if (pins.length) notes.push(`pinned: ${pins.join(', ')}`)
    // A pairwise question needs two trials that differ in a factor it varies, which the suite may
    // have narrowed away.
    const varies = variesBy(out)
    let narrowed = 0
    const kept = out.questions.flatMap((q) => {
      if (q.across === undefined) return [q]
      const factors = pairFactors(q.across).filter((f) => varies[f])
      if (!factors.length) return []
      if (factors.length === pairFactors(q.across).length) return [q]
      narrowed++
      return [{ ...q, across: factors }]
    })
    const plural = (n: number) => `${n} pairwise ${n === 1 ? 'question' : 'questions'}`
    const off = out.questions.length - kept.length
    if (off) notes.push(`${plural(off)} off (${tag})`)
    if (narrowed) notes.push(`${plural(narrowed)} narrowed (${tag})`)
    out.questions = kept
  }
  // --trials replaces the trials outright, so a best-of it replaces can't be refused.
  if (options.trials !== undefined) out.bestOf = undefined
  // After suite narrowing, which may turn the compare off or the best-of into a fixed count.
  if (out.bestOf !== undefined && out.compare?.variants.length) {
    const from = out.sources?.trials ?? 'the config'
    const set = from === where ? '' : ` from ${from}`
    throw new UsageError(
      `${where} compares environments, so it can't take trials: { bestOf: ${out.bestOf} }${set}: a lift needs the same number of trials on each side, and best-of stops each cell on its own. Set a fixed count on it, e.g. trials: 4.`,
    )
  }
  const hasCompare = Boolean(out.compare && out.compare.variants.length > 0)
  const authoredGates = normalizeGateList(out.gate)
  if (!hasCompare && !compareStripped && authoredGates.some((g) => g.kind === 'min-lift')) {
    throw new UsageError(
      `${where} uses minLift() in gate, which requires compare: { baseline, variants }. Drop minLift() or add compare.`,
    )
  }
  const { gated, gates, droppedMinLift } = resolveEvalGates(out.gate, suite?.gate, {
    compareStripped,
  })
  if (droppedMinLift) {
    notes.push(`minLift dropped (compare: false)`)
  }
  if (!hasCompare && gates.some((g) => g.kind === 'min-lift')) {
    throw new UsageError(
      `${where} uses minLift() in gate, which requires compare: { baseline, variants }. Drop minLift() or add compare.`,
    )
  }
  if (suite?.gate === false && normalizeGateList(out.gate).length > 0) {
    notes.push(`gate: false (suite ${suite.name})`)
  } else if (suite?.gate !== undefined && suite.gate !== false) {
    const added = normalizeGateList(suite.gate)
    if (added.length) notes.push(`+gate: ${gatesLabel(added)} (suite ${suite.name})`)
  }
  defaultRuns(out, notes, options)
  const resolved: Resolved = {
    ...out,
    trials: options.trials ?? out.trials ?? 1,
    minScore: out.minScore ?? 1,
    gated,
    gates,
  }
  return { resolved, notes, agents: agentsBeforeSuite, ...(skip ? { skip } : {}) }
}

/** Gives `out` its default trials when no level set them and `--trials` doesn't replace them. */
function defaultRuns(
  out: Cascading,
  notes: string[],
  options: { trials?: number; pooled?: boolean },
): void {
  if (out.trials !== undefined || options.trials !== undefined) return
  if (!out.compare?.variants.length) {
    out.trials = 1
    return
  }
  if (options.pooled) {
    out.trials = 1
    notes.push('trials 1 a case (compare with cases: the lift pairs cases)')
    return
  }
  out.trials = COMPARE_DEFAULT_TRIALS
  out.sources = { ...out.sources, trials: `compare default: ${COMPARE_DEFAULT_TRIALS} a side` }
  notes.push(`trials ${COMPARE_DEFAULT_TRIALS} (compare default)`)
}

/**
 * Refuses a suite's `agents` id allowlist entry that no collected eval runs on.
 */
export function checkSuiteAgents(
  suite: ResolvedSuite | null | undefined,
  configFile: string,
  collected: { agents: readonly string[]; partial: boolean },
): void {
  if (!suite || suite.agents?.kind !== 'ids' || !suite.agents.ids.length) return
  const ids = suite.agents.ids
  const unknown = ids.filter((id) => !collected.agents.includes(id))
  if (!unknown.length || (collected.partial && unknown.length < ids.length)) return
  const listed = unknown.map((id) => JSON.stringify(id)).join(', ')
  const have = [...collected.agents].sort()
  const evals = collected.partial ? 'eval in the selected files' : 'eval'
  const the = collected.partial ? 'the evals in the selected files' : 'the evals'
  throw new UsageError(
    `suites.${suite.name}.agents in ${configFile} lists ${listed}, which no ${evals} runs on. Agent ids ${the} run on: ${have.join(', ') || 'none'}.`,
  )
}

export type PlannedTrial = {
  cell: Cell
  agent: Agent
  sandbox: SandboxDescriptor
  environment: AppliedEnvironment
  egress: PlannedEgress
  /** Per-trial score threshold (0 to 1, default `1`). */
  minScore: number
  /** Whether this eval's gates can fail the run. */
  gated: boolean
  /** Resolved CI gates with provenance (`source: 'eval' | 'suite'`). */
  gates: ResolvedGate[]
  /** Set by `trials: { bestOf }`. */
  bestOf?: number
  n: number
  label: string
  /** The `vertex()` settings its agent runs on, when it resolved to Vertex AI. */
  vertex?: VertexSettings
}

/**
 * The sandbox a trial runs in: the resolved environment's (including an `.extend()`
 * parent's), else the cascaded option (`defineConfig` / group / eval), else
 * implicit Docker. A named environment is a total override: the config environment's sandbox is
 * not inherited.
 */
export const trialSandbox = (resolved: Resolved, env: AppliedEnvironment): SandboxDescriptor =>
  env.layers.findLast((l) => l.spec.sandbox)?.spec.sandbox ?? sandboxOf([], resolved.sandbox)

/**
 * Which level set this trial's sandbox: the cascade source of the environment that named one
 * (an `.extend()` child still names that environment), else the cascaded `sandbox` option, else
 * the config (implicit Docker).
 */
export function sandboxSetBy(
  planned: Pick<PlannedTrial, 'environment' | 'cell'>,
  resolved: Resolved,
  configFile: string,
): string {
  if (!planned.environment.layers.some((l) => l.spec.sandbox)) {
    return resolved.sources?.sandbox ?? configFile
  }
  return (
    (resolved.compare ? resolved.sources?.compare : resolved.sources?.environment) ?? configFile
  )
}

/**
 * Per agent: the baseline, then each variant it compares on; then trial numbers. `vertex` is the
 * run's `vertex()` settings, for each agent that resolved to Vertex AI.
 */
const cellTraits = (env: AppliedEnvironment): Pick<Cell, 'traits'> => {
  const traits = traitsOf(env.layers)
  return Object.keys(traits).length ? { traits } : {}
}

export function expand(
  resolved: Resolved,
  vertex?: VertexSettings,
  placeSandbox?: (sandbox: SandboxDescriptor) => SandboxDescriptor,
): PlannedTrial[] {
  const { compare } = resolved
  // The cell keeps the sandbox's id as written, wherever it's placed.
  const sandboxFor = (env: AppliedEnvironment) => {
    const sandbox = trialSandbox(resolved, env)
    const sid = sandboxId(sandbox)
    const placed = placeSandbox?.(sandbox) ?? sandbox
    return { sid, sandbox: placed === sandbox ? sandbox : { ...placed, id: sid } }
  }
  // An environment from another level is not applied beside a compare's baseline.
  const own: Array<Environment | undefined> = compare
    ? [compare.baseline]
    : resolved.environment.length
      ? resolved.environment
      : [undefined]
  const baselines = own.map((e) => applied(e))
  const trials: PlannedTrial[] = []
  for (const agent of resolved.agents) {
    const hid = harnessId(agent)
    const onVertex = agent.gateway === 'vertex' && agent.harness !== 'fake' ? vertex : undefined
    const cells: Array<{
      env: AppliedEnvironment
      sandbox: SandboxDescriptor
      cell: Cell
    }> = baselines.map((env) => {
      const { sandbox, sid } = sandboxFor(env)
      return {
        env,
        sandbox,
        cell: {
          key: cellKey(hid, env.name, sid),
          harness: hid,
          environment: env.name,
          sandbox: sid,
          role: 'baseline' as const,
          ...cellTraits(env),
        },
      }
    })
    if (compare && (!compare.agents || compare.agents.includes(hid))) {
      for (const v of compare.variants) {
        const env = applied(v)
        const { sandbox, sid } = sandboxFor(env)
        cells.push({
          env,
          sandbox,
          cell: {
            key: cellKey(hid, env.name, sid),
            harness: hid,
            environment: env.name,
            sandbox: sid,
            role: 'variant',
            variant: v.name,
            ...cellTraits(env),
          },
        })
      }
    }
    const hasVariants = cells.some((x) => x.cell.role === 'variant')
    for (const { env, sandbox, cell } of cells) {
      const axes = [
        resolved.agents.length > 1 ? hid : '',
        compare
          ? cell.role === 'baseline'
            ? 'baseline'
            : env.name
          : baselines.length > 1
            ? env.name
            : '',
      ].filter(Boolean)
      for (let n = 1; n <= resolved.trials; n++) {
        const label = [axes.join(' · '), resolved.trials > 1 ? `#${n}` : '']
          .filter(Boolean)
          .join(' ')
        trials.push({
          cell,
          agent,
          sandbox,
          environment: env,
          egress: plannedEgress(resolved.egress, agent, resolved.env, env.layers, onVertex),
          minScore: resolved.minScore,
          gated: resolved.gated && !(hasVariants && cell.role === 'baseline'),
          gates: resolved.gates,
          ...(resolved.bestOf !== undefined ? { bestOf: resolved.bestOf } : {}),
          n,
          label,
          ...(onVertex ? { vertex: onVertex } : {}),
        })
      }
    }
  }
  return trials
}

/** Warnings about what an eval's environments pull in, e.g. skills at a moving git ref. */
export function environmentWarnings(trials: PlannedTrial[]): string[] {
  const out = new Set<string>()
  for (const a of trials) {
    const workspace = workspaceOf(a.environment.layers)
    if (workspace && isMovingRef(workspace.ref)) {
      const ref = workspace.ref ? `moving ref "${workspace.ref}"` : 'no ref (the default branch)'
      out.add(
        `workspace git(${workspace.repo}) uses ${ref}: results aren't comparable over time. Pin a tag or SHA (the resolved commit is recorded either way).`,
      )
    }
    for (const layer of a.environment.layers) {
      for (const s of layer.spec.skills ?? []) {
        if (s.source === 'git' && isMovingRef(s.ref)) {
          const ref = s.ref ? `moving ref "${s.ref}"` : 'no ref (the default branch)'
          out.add(
            `skill.git(${s.repo}) uses ${ref}: results aren't comparable over time. Pin a tag or SHA (the resolved commit is recorded either way).`,
          )
        }
        if (s.source === 'registry' && !s.version) {
          out.add(
            `skill.registry(${s.id}) has no version: results aren't comparable over time. Pin one (the resolved commit is recorded either way).`,
          )
        }
      }
    }
    for (const warning of sandboxKind(a.sandbox).planWarnings?.(a.sandbox) ?? []) out.add(warning)
  }
  return [...out]
}

/** Secrets an isolated sandbox's trial would get as real values, because they have no `hosts`. */
export function unbrokered(env: EnvVars, trials: PlannedTrial[]): UnbrokeredSecret[] {
  const out = new Map<string, UnbrokeredSecret>()
  for (const a of trials) {
    if (!capabilitiesOf(a.sandbox).isolated) continue
    for (const s of unbrokeredSecrets(env, a.environment.layers)) out.set(s.label, s)
  }
  return [...out.values()]
}

/**
 * An optional secret whose host variable isn't set never reaches the sandbox, so it gets no
 * warning; nor does one `REEVAL_SECRETS_FILE` holds, whose variable is a placeholder and whose
 * mode says who gets the value.
 */
const reachesSandbox = (s: UnbrokeredSecret) =>
  (!s.optional || Boolean(process.env[s.from])) && !isPlaceholder(process.env[s.from])

/** `GEMINI_API_KEY → generativelanguage.googleapis.com` for each secret with `hosts`. */
const withHosts = (env: EnvVars, trial: PlannedTrial): string[] => [
  ...new Set(
    plannedSecrets(env, trial.environment.layers).flatMap((s) =>
      s.hosts ? [`${s.label} → ${s.hosts.join(', ')}`] : [],
    ),
  ),
]

/** The secrets a trial brokers: only a sandbox that brokers swaps a placeholder for its value. */
export const brokeredIn = (env: EnvVars, trial: PlannedTrial): string[] =>
  capabilitiesOf(trial.sandbox).brokers ? withHosts(env, trial) : []

/** The plan's note for secrets with `hosts` on a sandbox that can't broker them, which only ever has their placeholder. */
function unbrokeredHere(env: EnvVars, trials: PlannedTrial[]): string[] {
  const byProvider = new Map<string, Set<string>>()
  for (const a of trials) {
    if (capabilitiesOf(a.sandbox).brokers) continue
    const names = withHosts(env, a)
    if (!names.length) continue
    const provider = sandboxProvider(a.sandbox)
    const seen = byProvider.get(provider) ?? new Set()
    for (const name of names) seen.add(name)
    byProvider.set(provider, seen)
  }
  return [...byProvider].map(
    ([provider, names]) =>
      `not brokered (${provider} sandbox, placeholder only): ${[...names].join('; ')}`,
  )
}

/** The host variables a trial's secrets read, brokered or not. */
export const secretVarsIn = (env: EnvVars, trial: PlannedTrial): string[] => [
  ...new Set(plannedSecrets(env, trial.environment.layers).map((s) => s.from)),
]

const brokerHint = (s: UnbrokeredSecret) =>
  /^mcp\.[^.]+\.headers\./.test(s.label)
    ? 'give the MCP server an https:// URL (reeval brokers its header secrets over HTTPS only, to its own host unless they set hosts)'
    : `add the hosts it's sent to, e.g. secret.fromEnv('${s.from}', { hosts: ['api.example.com'] })`

export const unbrokeredWarning = (s: UnbrokeredSecret) =>
  s.checksOnly
    ? `${s.label} reaches the graders (c.exec, setup steps) as its real value. It's never in the agent's own environment, but a process a setup step leaves running holds it while the agent works. To give the graders only a placeholder, ${brokerHint(s)}.`
    : `${s.label} is in the sandbox as its real value. To give the agent only a placeholder, ${brokerHint(s)}.`

export const unbrokeredError = (s: UnbrokeredSecret, where: string, configFile: string) =>
  `${s.label} in ${where} isn't brokered, and secrets.unbrokered is 'error' in ${configFile}. To broker it, ${brokerHint(s)}.`

/** The trials' MCP headers written as plain strings that look like credentials, once each. */
export function plainHeaders(trials: PlannedTrial[]): PlainCredentialHeader[] {
  const out = new Map<string, PlainCredentialHeader>()
  for (const a of trials) {
    for (const h of plainCredentialHeaders(a.environment.layers)) out.set(h.label, h)
  }
  return [...out.values()]
}

const templateHint = (h: PlainCredentialHeader) =>
  `read it from a host variable with secret.template, e.g. secret.template('Bearer \${VAR}')${h.https ? '' : ' and give the MCP server an https:// URL'}`

export const plainHeaderWarning = (h: PlainCredentialHeader) =>
  `${h.label} is a plain string, so it's in the sandbox as its real value. To give the agent only a placeholder, ${templateHint(h)}.`

export const plainHeaderError = (h: PlainCredentialHeader, where: string, configFile: string) =>
  `${h.label} in ${where} is a plain string, and secrets.unbrokered is 'error' in ${configFile}. To broker it, ${templateHint(h)}.`

/** The trials' `env` strings that look like credentials, once each. */
export function plainEnv(env: EnvVars, trials: PlannedTrial[]): PlainCredentialEnv[] {
  const out = new Map<string, PlainCredentialEnv>()
  for (const a of trials) {
    for (const e of plainCredentialEnv(env, a.environment.layers)) out.set(e.label, e)
  }
  return [...out.values()]
}

/** A placeholder only works for a value sent to an HTTPS API: the gateway swaps it in nowhere else. */
const hostsExample = (e: PlainCredentialEnv) =>
  `secret.fromEnv('${e.name}', { hosts: ['api.example.com'] })`

const maskHint = (e: PlainCredentialEnv) =>
  e.plugin
    ? `write it as "\${${e.name}}" in the plugin's .mcp.json, so reeval reads it from the host variable ${e.name}`
    : `read it from a host variable with secret.fromEnv('${e.name}'); to give the agent only a placeholder too, add the hosts it's sent to if that's an HTTPS API, e.g. ${hostsExample(e)}`

export const plainEnvWarning = (e: PlainCredentialEnv) =>
  `${e.label} is a plain string that looks like a credential, so it's in the sandbox as its real value. To mask it in everything reeval writes, ${maskHint(e)}.`

const brokerEnvHint = (e: PlainCredentialEnv) =>
  e.plugin
    ? `declare the server with mcp.stdio() instead of the plugin's .mcp.json, whose host variables can't set hosts, and read it with ${hostsExample(e)}, naming the HTTPS hosts it's sent to`
    : `read it from a host variable with ${hostsExample(e)}, naming the HTTPS hosts it's sent to`

export const plainEnvError = (e: PlainCredentialEnv, where: string, configFile: string) =>
  `${e.label} in ${where} is a plain string that looks like a credential, and secrets.unbrokered is 'error' in ${configFile}. To broker it, ${brokerEnvHint(e)}.`

export const levelFromSource = (source: string): SandboxWarning['level'] => {
  if (source.startsWith('group(')) return 'group'
  // A grader's sandbox is set for the evals that use the grader.
  if (/^(evaluate|defineGrader)\(/.test(source) || /\.eval\.[cm]?[jt]s(?:[?#]|$)/.test(source)) {
    return 'eval'
  }
  return 'config'
}

/** @deprecated Use {@link levelFromSource} with the cascade source path. */
export const levelOf = (where: string): SandboxWarning['level'] => levelFromSource(where)

/**
 * A warning per privilege a trial's Docker sandbox adds, naming the level that set the
 * environment which owns that sandbox: the config when no group or eval did.
 */
export function sandboxWarnings(
  trials: PlannedTrial[],
  resolved: Resolved,
  origin: { configFile: string; file: string | null },
): SandboxWarning[] {
  const out: SandboxWarning[] = []
  const seen = new Set<string>()
  for (const a of trials) {
    const privileges = sandboxKind(a.sandbox).privileges(a.sandbox)
    const devices = privileges.devices ?? []
    if (!privileges.root && !privileges.capabilities.length && !devices.length) continue
    const source =
      (!a.environment.layers.some((l) => l.spec.sandbox)
        ? resolved.sources?.sandbox
        : resolved.compare
          ? resolved.sources?.compare
          : resolved.sources?.environment) ?? origin.configFile
    const where = sandboxSetBy(a, resolved, origin.configFile)
    const level = levelFromSource(source)
    const file = level === 'eval' || level === 'group' ? origin.file : null
    if (privileges.root) {
      const message = `running as root in the sandbox: ${where} (docker({ root: true }))`
      const key = `${file}\0${message}`
      if (!seen.has(key)) {
        seen.add(key)
        out.push({ kind: 'root', level, where, file, message })
      }
    }
    if (privileges.capabilities.length) {
      const list = privileges.capabilities.map((c) => `'${c}'`).join(', ')
      const message = `extra capabilities in the sandbox: ${where} (docker({ capabilities: [${list}] }))`
      const key = `${file}\0${message}`
      if (!seen.has(key)) {
        seen.add(key)
        out.push({
          kind: 'capabilities',
          level,
          where,
          file,
          capabilities: [...privileges.capabilities],
          message,
        })
      }
    }
    if (devices.length) {
      const list = devices.map((d) => `'${d}'`).join(', ')
      const message = `host devices in the sandbox: ${where} (docker({ devices: [${list}] }))`
      const key = `${file}\0${message}`
      if (!seen.has(key)) {
        seen.add(key)
        out.push({ kind: 'devices', level, where, file, devices: [...devices], message })
      }
    }
  }
  return out
}

/** The plan row for an eval. */
export function evalPlan(
  r: ResolvedEval,
  trials: PlannedTrial[],
  origin: { configFile: string; file: string | null },
): EvalPlan {
  const { resolved, skip } = r
  const capture = captureNote(resolved.capture)
  const notes = [...r.notes, ...(capture ? [capture] : []), ...unbrokeredHere(resolved.env, trials)]
  return {
    harnesses: skip ? 0 : resolved.agents.length,
    variants: resolved.compare
      ? { run: resolved.compare.variants.length, of: resolved.compare.of }
      : null,
    ...(resolved.compare
      ? {
          compare: { baseline: resolved.compare.baseline.name },
        }
      : {}),
    ...(!skip && resolved.questions.length ? { questions: resolved.questions } : {}),
    trials: resolved.trials,
    ...(resolved.bestOf !== undefined ? { bestOf: resolved.bestOf } : {}),
    minScore: resolved.minScore,
    gated: resolved.gated,
    gates: resolved.gates,
    totalTrials: skip ? 0 : trials.length,
    notes,
    ...(skip ? { skip } : {}),
    warnings: [
      ...environmentWarnings(trials),
      ...(skip ? [] : questionWarnings(resolved)),
      ...unbrokered(r.resolved.env, trials).filter(reachesSandbox).map(unbrokeredWarning),
      ...plainHeaders(trials).map(plainHeaderWarning),
      ...plainEnv(r.resolved.env, trials).map(plainEnvWarning),
    ],
    sandboxWarnings: skip ? [] : sandboxWarnings(trials, resolved, origin),
    brokered: [...new Set(trials.flatMap((a) => brokeredIn(r.resolved.env, a)))],
    egress: [
      ...new Map(
        trials.map((a) => {
          const e = {
            environment: a.environment.name,
            harness: harnessId(a.agent),
            policy: ownEgressLabel(a.egress) || 'proxy',
            auto: autoHosts(a.egress),
          }
          return [JSON.stringify(e), e] as const
        }),
      ).values(),
    ],
    workspaces: [
      ...new Set(
        trials.flatMap((a) => {
          const w = workspaceOf(a.environment.layers)
          return w ? [workspaceLabel(w)] : []
        }),
      ),
    ],
    ...(capture ? { capture: resolved.capture } : {}),
  }
}

/** A pairwise question that shows each side's trajectory, asked of two agents: tool names unblind it. */
function questionWarnings(resolved: Resolved): string[] {
  if (resolved.agents.length < 2) return []
  return resolved.questions
    .filter((q) => pairFactors(q.across).includes('agent') && q.state?.trajectory)
    .map(
      (q) =>
        `question "${q.question}" shows the trajectory, which names each agent's tools, so its agent pairs aren't blind. Ask it with across: 'environment', or leave the trajectory out.`,
    )
}

function captureNote(c: CaptureOptions): string | undefined {
  const parts: string[] = []
  if (c.viewport === 'full-page') parts.push('full-page')
  else if (c.viewport) parts.push(`${c.viewport.width}×${c.viewport.height}`)
  if (c.timeout !== undefined) {
    parts.push(typeof c.timeout === 'number' ? `${c.timeout}ms` : c.timeout)
  }
  if (c.browser === false) parts.push('browser false')
  if (c.model) parts.push(`model ${c.model}`)
  return parts.length ? `capture: ${parts.join(' · ')}` : undefined
}

/** `--tag a --tag !b`: every entry must hold. */
export function matchesTags(tags: string[], filters: string[]): boolean {
  return filters.every((f) => (f.startsWith('!') ? !tags.includes(f.slice(1)) : tags.includes(f)))
}
