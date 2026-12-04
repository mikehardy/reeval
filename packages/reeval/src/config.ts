import { existsSync, readFileSync } from 'node:fs'
import { availableParallelism, totalmem } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { parseDocument } from 'yaml'
import { boatProviderProblem } from './contract/boat.ts'
import { configDataProblem } from './contract/config.ts'
import { daytonaProviderProblem } from './contract/daytona.ts'
import { GATEWAY_NAMES, gatewayDescriptorSchema } from './contract/gateway.ts'
import { judgeProblem } from './contract/judge.ts'
import { closest, oneOf } from './contract/shared.ts'
import { vercelProviderProblem } from './contract/vercel.ts'
import { parseDuration } from './duration.ts'
import { inCI } from './env.ts'
import {
  environmentFrom,
  environmentPaths,
  helpersFor,
  isEnvironment,
  isSecret,
  type MissingHostFile,
  sandboxPaths,
} from './environment.ts'
import { UsageError } from './errors.ts'
import { evalRoot } from './eval-id.ts'
import { EXPORTERS } from './exporters.ts'
import { gatewayScope, modelGatewayOrNone } from './gateway/models.ts'
import { DEFAULT_GATEWAYS, gatewayHelper } from './gateway/resolve.ts'
import { VERTEX_PROJECT_ENV } from './gateway/vertex.ts'
import { builtinFromData } from './grade/builtins.ts'
import { graderDef } from './grade/define.ts'
import type { Grader } from './grade/types.ts'
import {
  AGENTS,
  DEFAULT_HARNESS,
  HARNESS_EXAMPLE,
  harnessCredentials,
  isAgentKind,
} from './harness/agents.ts'
import type { ExportFormat } from './history/types.ts'
import { fromCwd } from './ids.ts'
import { reevalJiti } from './jiti.ts'
import {
  checkModelString,
  judgeCredentials,
  modelKeyOptions,
  RECOMMENDED_JUDGE_MODEL,
} from './judge/index.ts'
import { defaultIncludeGlobs } from './language-runner/adapter.ts'
import { isObjectLike } from './object.ts'
import { checkGate, checkHarnesses, checkOptions, checkTrials, mergeSnapshot } from './options.ts'
import { ORACLE_NAME } from './oracle/define.ts'
import { badCharacterAt } from './redact.ts'
import { ownFileURL } from './root.ts'
import { type Credential, isSandboxKind, sandboxKind } from './sandbox/kinds.ts'
import { docker } from './sandbox.ts'
import { resolveHistory } from './store/resolve.ts'
import type {
  Agent,
  Budget,
  BuiltinGraderData,
  ConfigHelpers,
  Duration,
  EnvVars,
  FakeExplainModel,
  FakeJudgeModel,
  GatewayDescriptor,
  GatewayName,
  PlannedGrader,
  ReevalConfig,
  ReevalConfigData,
  ResolvedConfig,
  ResolvedHistory,
  ResolvedSuite,
  SandboxDescriptor,
  SerializedEvalMatcher,
  Suite,
  TrialMeta,
} from './types.ts'

export { UsageError }

const CONFIG_KEYS = [
  'include',
  'graders',
  'gateway',
  'agents',
  'sandbox',
  'environment',
  'trials',
  'minScore',
  'gate',
  'env',
  'egress',
  'judge',
  'capture',
  'decide',
  'timeout',
  'snapshot',
  'concurrency',
  'record',
  'exports',
  'history',
  'budget',
  'suites',
  'defaultSuite',
  'secrets',
  'debug',
  'explain',
  'cloud',
  'provider',
]
const SUITE_KEYS = [
  'kind',
  'name',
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
]
const REMOVED_PROFILE_SUITE_KEYS = new Set([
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
])

export type ConfigInput = ReevalConfig | ((helpers: ConfigHelpers) => ReevalConfig)

/** `T` with each key `Shape` doesn't have typed `never`. */
type NoOtherKeys<T, Shape> = T & { [K in Exclude<keyof T, keyof Shape>]: never }

/**
 * The config: a plain object, or a callback that destructures the helpers it needs, e.g.
 * `defineConfig(({ secret }) => ({ env: { KEY: secret.fromEnv('KEY') } }))`. Typed as the
 * config rather than as the value passed, so a key it doesn't have is a type error. TypeScript
 * doesn't check a callback's returned object for keys it doesn't have, so `NoOtherKeys` does,
 * at the top level.
 */
export function defineConfig(config: ReevalConfig): ReevalConfig
export function defineConfig<R extends ReevalConfig>(
  config: (helpers: ConfigHelpers) => NoOtherKeys<R, ReevalConfig>,
): (helpers: ConfigHelpers) => ReevalConfig
export function defineConfig(config: ConfigInput): ConfigInput {
  return config
}

export { parseDuration }

/** The script configs `reeval` looks for in each directory, first match first, as Vitest orders its own. */
const SCRIPT_FILES = ['ts', 'mts', 'cts', 'js', 'mjs', 'cjs'].map((ext) => `reeval.config.${ext}`)

/** The data configs, for projects without TypeScript: one of them, and no script config beside it. */
const YAML_FILES = ['reeval.yaml', 'reeval.yml']

/** Every file name `reeval` looks for in each directory. */
export const CONFIG_FILES = [...SCRIPT_FILES, ...YAML_FILES]

/** True for a `reeval.yaml`-style config, which is data rather than a module. */
export const isYamlConfig = (path: string): boolean => /\.ya?ml$/i.test(path)

const DEFAULT_CONFIG_FILE = 'reeval.config.ts'

/** The names `findConfig` looks for, as doctor and the missing-config error list them. */
export const configFilesPhrase = (): string =>
  `${CONFIG_FILES[0]} (or ${CONFIG_FILES.slice(1).join(', ')})`

/** Usage error when `findConfig()` finds nothing: same names as doctor, plus `reeval init`. */
export const missingConfigMessage = (): string =>
  `No ${configFilesPhrase()} here or above. Run reeval init.`

/** A found config path, or the missing-config usage error. */
export function requireConfig(path: string | undefined): string {
  if (path === undefined) throw new UsageError(missingConfigMessage())
  return path
}

/**
 * The nearest config file in `from` or a directory above it, up to the filesystem root, the way
 * Vitest and ESLint find theirs. A git or workspace root doesn't stop the search: a nested
 * project's own config is nearer, so it wins.
 */
export function findConfig(from = process.cwd()): string | undefined {
  for (let dir = resolve(from); ; dir = dirname(dir)) {
    const script = SCRIPT_FILES.find((name) => existsSync(join(dir, name)))
    const yaml = YAML_FILES.filter((name) => existsSync(join(dir, name)))
    const found = [...(script ? [script] : []), ...yaml]
    if (found.length > 1) {
      const where = fromCwd(dir) || '.'
      throw new UsageError(
        `${found.join(' and ')} are both in ${where}: reeval reads one config per directory. Keep one, or pass --config.`,
      )
    }
    if (found[0]) return join(dir, found[0])
    if (dirname(dir) === dir) return undefined
  }
}

/** The config a command reads: `--config` (from the current directory), else the nearest one. */
export const configPathFor = (flag: string | undefined): string | undefined =>
  flag === undefined ? findConfig() : resolve(flag)

/** The config file as the user would type it from the current directory. */
export const configLabel = (path: string): string => fromCwd(path) || path

/**
 * Loads the config at `path` (see `configPathFor`); its directory is the project root. Without a
 * path, every key takes its default and the current directory is the root. `reeval run` and
 * `reeval image build` refuse a missing file before this.
 */
export async function loadConfig(
  path: string | undefined,
  command = 'run',
  suite: string | undefined = undefined,
): Promise<ResolvedConfig> {
  if (path === undefined) return resolveConfig({}, process.cwd(), DEFAULT_CONFIG_FILE)
  const root = dirname(path)
  const configPath = configLabel(path)
  if (!existsSync(path)) throw new UsageError(`Config file not found: ${configPath}`)
  if (isYamlConfig(path)) {
    return resolveConfigData(
      parseYamlConfig(readFileSync(path, 'utf8'), configPath),
      root,
      configPath,
    )
  }
  const exported = await importScriptConfig(path, root, configPath, command, suite)
  const resolved = resolveConfig(exported, root, configPath)
  resolved.configPath = resolve(path)
  return resolved
}

async function importScriptConfig(
  path: string,
  root: string,
  configPath: string,
  command: string,
  suite: string | undefined,
): Promise<ReevalConfig> {
  const jiti = await reevalJiti(ownFileURL('dist/cli.js').href, { moduleCache: false })
  const module = (await jiti.import(path)) as Record<string, unknown>
  // Without this, a config that forgets `export default` would run the default harness for real.
  if (!module || typeof module !== 'object' || !('default' in module)) {
    const names = module && typeof module === 'object' ? Object.keys(module) : []
    const exportsNote = names.length ? ` (it exports ${names.join(', ')})` : ''
    throw new UsageError(
      `${configPath} has no default export${exportsNote}. Write export default defineConfig({…}).`,
    )
  }
  let exported = module.default as ConfigInput | Promise<ReevalConfig>
  if (typeof exported === 'function') {
    const hostEnv = process.env
    exported = exported({ ...helpersFor(root), ci: inCI(hostEnv), command, hostEnv, suite })
    if (exported instanceof Promise) {
      throw new UsageError(
        `The defineConfig callback in ${configPath} returned a Promise. It runs once when the config loads and must return the config synchronously.`,
      )
    }
  }
  if (!exported || typeof exported !== 'object' || exported instanceof Promise) {
    throw new UsageError(
      `${configPath}'s default export must be defineConfig({…}) (got ${exported instanceof Promise ? 'a Promise' : JSON.stringify(exported)}). Write export default defineConfig({…}).`,
    )
  }
  return exported
}

/**
 * Load live `Grader[]` (including `defineGrader()` and `judge()`) from a TS/JS config file in a
 * worker process, where `ResolvedConfig` arrived over IPC without functions.
 */
export async function loadConfigGraders(
  absConfigPath: string,
  command = 'run',
  suiteName?: string,
): Promise<Grader[]> {
  const root = dirname(absConfigPath)
  const configPath = configLabel(absConfigPath)
  const exported = await importScriptConfig(absConfigPath, root, configPath, command, suiteName)
  const out: Grader[] = []
  const append = (list: ReadonlyArray<Grader | BuiltinGraderData> | undefined, where: string) => {
    if (!list?.length) return
    const { runtime } = parseGraders(list, where, true)
    for (const g of runtime) {
      const def = graderDef(g)
      const i = out.findIndex((existing) => graderDef(existing)?.name === def?.name)
      if (i >= 0) out[i] = g
      else out.push(g)
    }
  }
  append(exported.graders, `graders in ${configPath}`)
  if (suiteName && Array.isArray(exported.suites)) {
    const found = exported.suites.find((s) => s?.name === suiteName)
    if (found?.graders) append(found.graders, `suites.${suiteName}.graders in ${configPath}`)
  }
  return out
}

/** A `reeval.yaml`'s text as data: an empty file is an empty config. */
export function parseYamlConfig(text: string, file: string): unknown {
  const doc = parseDocument(text, { prettyErrors: true })
  const [error] = doc.errors
  if (error) throw new UsageError(`${file} isn't valid YAML: ${error.message.trimEnd()}`)
  return doc.toJS() ?? {}
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** A config's host file (a Dockerfile, an SSH key) that isn't there, named by its field. */
const missingIn =
  (file: string): MissingHostFile =>
  (field, full) => {
    throw new UsageError(
      `${field} in ${file}: ${full} doesn't exist. Paths in ${file} are relative to its directory.`,
    )
  }

/**
 * The config with `sandbox`, when written as data, given absolute host paths against `root`.
 * With `environment`, an environment written as data (a `reeval.yaml`'s) gets its layers' paths
 * resolved too; a script config's come from `defineEnvironment`, which resolves them against its
 * own file.
 */
function withHostPaths<T extends object>(
  config: T,
  root: string,
  file: string,
  { environment = false } = {},
): T {
  const missing = missingIn(file)
  if (!isRecord(config)) return config
  const out = { ...config } as Record<string, unknown>
  if ('sandbox' in out) {
    out.sandbox = sandboxPaths(out.sandbox, root, 'sandbox', missing)
  }
  if (environment && 'environment' in out) {
    out.environment = Array.isArray(out.environment)
      ? out.environment.map((e, i) => environmentPaths(e, root, `environment[${i}]`, missing))
      : environmentPaths(out.environment, root, 'environment', missing)
  }
  return out as T
}

/** The config from its data form: each environment's data becomes an `Environment` again. */
function configFromData(data: Record<string, unknown>): ReevalConfig {
  const { environment } = data
  const from = (e: unknown) => (isEnvironment(e) ? environmentFrom(e) : e)
  if (Array.isArray(environment))
    return { ...data, environment: environment.map(from) } as ReevalConfig
  return (
    isEnvironment(environment) ? { ...data, environment: from(environment) } : data
  ) as ReevalConfig
}

/**
 * Expands `reeval.yaml` shorthand for `host()` sandboxes (`sandbox: host`, `sandbox: { host: … }`)
 * into canonical `{ kind: 'host', … }` descriptors so path resolution and validation behave
 * identically to TypeScript `host()`.
 */
function normalizeSandboxData(value: unknown, field: string, file: string): unknown {
  if (value === 'host') return { kind: 'host' }
  if (isRecord(value) && 'host' in value && Object.keys(value).length === 1) {
    const opts = value.host
    if (opts === null || opts === undefined) return { kind: 'host' }
    if (!isRecord(opts)) {
      throw new UsageError(
        `${field}.host in ${file} must be an object (got ${JSON.stringify(opts)})`,
      )
    }
    if ('kind' in opts) {
      throw new UsageError('Unknown host() option "kind".')
    }
    return { kind: 'host', ...opts }
  }
  return value
}

/**
 * Expands shorthand `environment: { sandbox: host, egress: allow-all }` (an inline environment
 * spec without `kind: 'environment'`) and any `host` sandbox shorthand inside environment layers
 * into canonical `EnvironmentData`.
 */
function normalizeEnvironmentData(
  value: unknown,
  field: string,
  file: string,
  defaultName = 'default',
): unknown {
  if (!isRecord(value)) return value
  if ('kind' in value) {
    if (!Array.isArray(value.layers)) return value
    return {
      ...value,
      layers: value.layers.map((layer, i) => {
        if (!isRecord(layer) || !isRecord(layer.spec) || !('sandbox' in layer.spec)) return layer
        return {
          ...layer,
          spec: {
            ...layer.spec,
            sandbox: normalizeSandboxData(
              layer.spec.sandbox,
              `${field}.layers[${i}].spec.sandbox`,
              file,
            ),
          },
        }
      }),
    }
  }
  // Leave malformed `EnvironmentData` (missing `kind`, e.g. `{ name, layers }`) alone so config
  // validation reports the real shape error instead of wrapping it in a default layer.
  if ('layers' in value || 'name' in value) return value
  const spec = {
    ...value,
    ...('sandbox' in value
      ? { sandbox: normalizeSandboxData(value.sandbox, `${field}.sandbox`, file) }
      : {}),
  }
  return { kind: 'environment', name: defaultName, layers: [{ name: defaultName, spec }] }
}

function normalizeConfigData(
  input: Record<string, unknown>,
  file: string,
): Record<string, unknown> {
  const out = { ...input }
  if ('sandbox' in out) {
    out.sandbox = normalizeSandboxData(out.sandbox, 'sandbox', file)
  }
  if ('environment' in out) {
    out.environment = Array.isArray(out.environment)
      ? out.environment.map((e, i, arr) =>
          normalizeEnvironmentData(
            e,
            `environment[${i}]`,
            file,
            arr.length > 1 ? `default-${i + 1}` : 'default',
          ),
        )
      : normalizeEnvironmentData(out.environment, 'environment', file)
  }
  return out
}

/**
 * Resolves a config in its data form (a parsed `reeval.yaml`, or `ReevalConfigData` from another
 * language) whose relative host paths resolve against `root`, its directory: `resolveConfig`'s
 * checks name a mistake in their own words first, and the config contract refuses anything they
 * let through, such as a `null` or a misspelled nested key.
 */
export function resolveConfigData(input: unknown, root: string, file: string): ResolvedConfig {
  if (!isRecord(input)) {
    throw new UsageError(
      `${file} must be a mapping of config keys, like agents: and judge: (got ${JSON.stringify(input)})`,
    )
  }
  const data = withHostPaths(normalizeConfigData(input, file), root, file, { environment: true })
  // `resolveConfig` would ask for `defineEnvironment(…)`, which a data config can't call.
  const { environment } = data as ReevalConfigData
  if ([environment].flat().some((e) => e !== undefined && !isEnvironment(e))) {
    const problem = configDataProblem(data, file)
    if (problem) throw new UsageError(problem)
  }
  let resolved: ResolvedConfig
  try {
    resolved = resolveConfig(configFromData(data), root, file, { allowRuntimeGraders: false })
  } catch (error) {
    if (error instanceof UsageError) throw error
    const problem = configDataProblem(data, file)
    if (problem) throw new UsageError(problem)
    throw error
  }
  const problem = configDataProblem(data, file)
  if (problem) throw new UsageError(problem)
  return resolved
}

const RECORD = ['manual', 'ci', 'always'] as const

const REMOVED_PROFILE_HINT =
  'profiles was removed in favor of suites (defineSuite(name, spec)). Infra and routing fields (provider, cloud, gateway, judge) now live at top-level defineConfig or CLI flags.'

const unknownKey = (value: object, allowed: string[], where: string, file: string) => {
  const key = Object.keys(value).find((k) => !allowed.includes(k))
  if (key === undefined) return
  const hints: Record<string, string> = {
    reuse: 'Reusing baseline results from .history isn’t built yet; every run runs its baselines.',
    compare: 'compare only goes on an eval; a suite can turn it off with compare: false.',
    harnesses: 'Did you mean "agents"?',
    profiles: REMOVED_PROFILE_HINT,
    defaultProfile: 'defaultProfile was removed in favor of defaultSuite.',
    environments: 'Did you mean "environment"?',
    target:
      'target was removed in favor of gate (allPass(), anyPass(), passRate(), minLift()) and minScore.',
    analysis: 'analysis was renamed to explain.',
  }
  const near = key === 'runs' && allowed.includes('trials') ? 'trials' : closest(key, allowed)
  const hint = hints[key] ?? (near ? `Did you mean "${near}"?` : `Use ${allowed.join(', ')}.`)
  throw new UsageError(`Unknown option "${key}" in ${where} in ${file}. ${hint}`)
}

export function checkBudget(budget: unknown, where: string, file: string): Budget {
  if (budget === undefined) return {}
  if (typeof budget !== 'object' || budget === null) {
    throw new UsageError(
      `${where} in ${file} must be an object like { trials: 20, duration: '1h' } (got ${JSON.stringify(budget)})`,
    )
  }
  if ('usd' in budget || 'tokens' in budget) {
    throw new UsageError(
      `${where}.${'usd' in budget ? 'usd' : 'tokens'} in ${file} isn't supported yet: reeval records the tokens and cost of each trial, but enforces no cost or token budget. Cap the run with trials or duration.`,
    )
  }
  unknownKey(budget, ['trials', 'duration'], where, file)
  const { trials, duration } = budget as Budget
  if (trials !== undefined && !(Number.isInteger(trials) && trials >= 1)) {
    throw new UsageError(
      `${where}.trials in ${file} must be a whole number of at least 1 (got ${JSON.stringify(trials)})`,
    )
  }
  if (duration !== undefined) parseDuration(duration)
  return { ...(trials ? { trials } : {}), ...(duration ? { duration } : {}) }
}

const describeValue = (v: unknown) => {
  if (!isObjectLike(v)) return JSON.stringify(v)
  const { harness } = v
  if (harness === 'fake') return 'fakeAgent({ … })'
  return isAgentKind(harness) ? `${AGENTS[harness]?.factory ?? harness}({ … })` : 'an object'
}

type ParsedGraders = {
  data: BuiltinGraderData[]
  planned: PlannedGrader[]
  runtime: Grader[]
  hasRuntime: boolean
}

function plannedFromDef(def: NonNullable<ReturnType<typeof graderDef>>): PlannedGrader {
  return {
    name: def.name,
    kind: def.builtin ? 'builtin' : def.run.kind,
    weight: def.weight,
    required: def.required,
    ...(!def.score && (def.run.kind === 'judge' || (def.builtin && def.builtin.kind !== 'observed'))
      ? { recordsOnly: true as const }
      : {}),
  }
}

function parseGraders(value: unknown, where: string, allowRuntime: boolean): ParsedGraders {
  if (!Array.isArray(value)) {
    throw new UsageError(
      `${where} must be a list of graders, e.g. graders: [noPageErrors('home')] (got ${typeof value})`,
    )
  }
  const data: BuiltinGraderData[] = []
  const planned: PlannedGrader[] = []
  const runtime: Grader[] = []
  let hasRuntime = false
  const names: string[] = []

  for (const item of value) {
    const existing = graderDef(item)
    const hydrated = existing ? (item as Grader) : builtinFromData(item, where)
    const def = existing ?? graderDef(hydrated)
    if (!def) {
      throw new UsageError(`${where} contains an invalid grader (got ${describeValue(item)})`)
    }
    if (def.builtin?.data) {
      data.push(def.builtin.data)
    } else if (!allowRuntime) {
      throw new UsageError(
        `${where} in YAML takes only reeval/graders' built-ins with plain data options: ${def.name} requires a TypeScript config.`,
      )
    } else {
      hasRuntime = true
    }
    planned.push(plannedFromDef(def))
    runtime.push(hydrated)
    names.push(def.name)
  }

  const twice = names.find((n, i) => names.indexOf(n) !== i)
  if (twice) {
    throw new UsageError(`${where} has two graders named ${twice}. Pass name to tell them apart.`)
  }
  return { data, planned, runtime, hasRuntime }
}

function checkSuite(
  raw: unknown,
  index: number,
  file: string,
  allowRuntimeGraders: boolean,
): {
  suite: Omit<ResolvedSuite, 'reason'>
  rawHistory: Suite['history']
  runtimeGraders: Grader[]
  hasRuntimeGraders: boolean
} {
  const label = `suites[${index}]`
  if (!isObjectLike(raw)) {
    throw new UsageError(
      `${label} in ${file} must be a suite from defineSuite(name, spec) (got ${JSON.stringify(raw)})`,
    )
  }
  const name = raw.name
  if (typeof name !== 'string' || !name.trim()) {
    throw new UsageError(
      `${label}.name in ${file} must be a non-empty string (got ${JSON.stringify(name)})`,
    )
  }
  const where = `suites.${name}`
  if ('kind' in raw && raw.kind !== undefined && raw.kind !== 'suite') {
    throw new UsageError(
      `${where}.kind in ${file} must be 'suite' (got ${JSON.stringify(raw.kind)})`,
    )
  }
  for (const key of Object.keys(raw)) {
    if (REMOVED_PROFILE_SUITE_KEYS.has(key)) {
      const hint =
        key === 'limit'
          ? 'Put trials, maxTrials, compare: false, or agents directly on the suite instead of under limit.'
          : `${key} does not belong on a suite; configure infra and routing at top-level defineConfig or via CLI flags.`
      throw new UsageError(`Option "${key}" is not allowed in ${where} in ${file}. ${hint}`)
    }
  }
  unknownKey(raw, SUITE_KEYS, where, file)
  const s = raw as Suite

  if (
    s.files !== undefined &&
    (!Array.isArray(s.files) ||
      s.files.length === 0 ||
      s.files.some((f) => typeof f !== 'string' || !f))
  ) {
    throw new UsageError(
      `${where}.files in ${file} must be a non-empty list of file glob patterns (got ${JSON.stringify(s.files)})`,
    )
  }
  if (
    s.tags !== undefined &&
    (!Array.isArray(s.tags) || s.tags.some((t) => typeof t !== 'string'))
  ) {
    throw new UsageError(
      `${where}.tags in ${file} must be a list of tag filters, e.g. tags: ['smoke'] (got ${JSON.stringify(s.tags)})`,
    )
  }

  let evals: SerializedEvalMatcher[] | undefined
  if (s.evals !== undefined) {
    if (!Array.isArray(s.evals) || s.evals.length === 0) {
      throw new UsageError(
        `${where}.evals in ${file} must be a non-empty list of eval names or regular expressions (got ${JSON.stringify(s.evals)})`,
      )
    }
    evals = s.evals.map((entry, i): SerializedEvalMatcher => {
      if (typeof entry === 'string') return entry
      if (entry instanceof RegExp) {
        return { regexp: entry.source, flags: entry.flags }
      }
      if (isObjectLike(entry) && typeof (entry as { regexp?: unknown }).regexp === 'string') {
        const obj = entry as { regexp: string; flags?: unknown }
        const flags = typeof obj.flags === 'string' ? obj.flags : ''
        try {
          new RegExp(obj.regexp, flags)
        } catch (err) {
          throw new UsageError(
            `${where}.evals[${i}] in ${file} is not a valid regular expression: ${(err as Error).message}`,
          )
        }
        return { regexp: obj.regexp, flags }
      }
      throw new UsageError(
        `${where}.evals[${i}] in ${file} must be a string or RegExp (got ${JSON.stringify(entry)})`,
      )
    })
  }

  if (s.trials !== undefined) checkTrials(s.trials, `${where}.trials in ${file}`)
  if (s.maxTrials !== undefined && !(Number.isInteger(s.maxTrials) && s.maxTrials >= 1)) {
    throw new UsageError(
      `${where}.maxTrials in ${file} must be a whole number of at least 1 (got ${JSON.stringify(s.maxTrials)})`,
    )
  }
  if (s.compare !== undefined && s.compare !== false) {
    throw new UsageError(
      `${where}.compare in ${file} can only be false (got ${JSON.stringify(s.compare)})`,
    )
  }

  let agents: ResolvedSuite['agents']
  if (s.agents !== undefined) {
    const list = Array.isArray(s.agents) ? s.agents : isObjectLike(s.agents) ? [s.agents] : null
    if (!list || list.length === 0) {
      throw new UsageError(
        `${where}.agents in ${file} must be a non-empty list of agents or agent ids (got ${JSON.stringify(s.agents)})`,
      )
    }
    const allStrings = list.every((a) => typeof a === 'string')
    const anyStrings = list.some((a) => typeof a === 'string')
    if (allStrings) {
      agents = { kind: 'ids', ids: list as string[] }
    } else if (anyStrings) {
      throw new UsageError(
        `${where}.agents in ${file} cannot mix agent descriptors and agent id strings. List either agents (e.g. [claudeCode(…)]) or agent ids (e.g. ['claude-code:…']).`,
      )
    } else {
      const descriptors = list as Agent[]
      checkHarnesses(descriptors, `${where} in ${file}`)
      agents = { kind: 'descriptors', agents: descriptors }
    }
  }

  if (s.record !== undefined && !RECORD.includes(s.record)) {
    throw new UsageError(
      `${where}.record in ${file} is ${oneOf(RECORD)} (got ${JSON.stringify(s.record)})`,
    )
  }
  const budget = checkBudget(s.budget, `${where}.budget`, file)

  const parsedGraders =
    s.graders !== undefined
      ? parseGraders(s.graders, `${where}.graders in ${file}`, allowRuntimeGraders)
      : { data: [], planned: [], runtime: [], hasRuntime: false }

  if (s.gate !== undefined && s.gate !== false) {
    checkGate(s.gate, `${where} in ${file}`)
  }
  if (s.oracle !== undefined) {
    const okList =
      Array.isArray(s.oracle) &&
      s.oracle.length > 0 &&
      s.oracle.every((item) => typeof item === 'string' && ORACLE_NAME.test(item))
    if (typeof s.oracle !== 'boolean' && !okList) {
      throw new UsageError(
        `${where}.oracle in ${file} must be true, false or a non-empty list of oracle names, e.g. oracle: true or oracle: ['reference'] (got ${JSON.stringify(s.oracle)})`,
      )
    }
  }

  const suite: Omit<ResolvedSuite, 'reason'> = {
    name,
    ...(s.files ? { files: s.files } : {}),
    tags: s.tags ?? [],
    ...(evals ? { evals } : {}),
    ...(s.trials !== undefined ? { trials: s.trials } : {}),
    ...(s.maxTrials !== undefined ? { maxTrials: s.maxTrials } : {}),
    ...(s.compare === false ? { compare: false as const } : {}),
    ...(agents ? { agents } : {}),
    budget,
    ...(s.record !== undefined ? { record: s.record } : {}),
    ...(s.history === false ? { history: false as const } : {}),
    ...(parsedGraders.data.length ? { graders: parsedGraders.data } : {}),
    ...(parsedGraders.planned.length ? { plannedGraders: parsedGraders.planned } : {}),
    ...(parsedGraders.hasRuntime ? { hasRuntimeGraders: true } : {}),
    ...(s.gate !== undefined ? { gate: s.gate } : {}),
    ...(s.oracle === true
      ? { oracle: true as const }
      : Array.isArray(s.oracle) && s.oracle.length > 0
        ? { oracle: [...s.oracle] }
        : {}),
  }

  return {
    suite,
    rawHistory: s.history,
    runtimeGraders: parsedGraders.runtime,
    hasRuntimeGraders: parsedGraders.hasRuntime,
  }
}

const GATEWAY_EXAMPLE = 'gateway: [vercel()]'
const isGatewayName = (v: unknown): v is GatewayName =>
  typeof v === 'string' && (GATEWAY_NAMES as readonly string[]).includes(v)

/**
 * A `gateway` list as descriptors: each entry is a helper's descriptor, or as data its name or a
 * one-key map from its name to its settings. `direct()` ends the list unless it's listed in
 * another place, and `direct({ enabled: false })` leaves it out, so the resolved list is the one
 * every route walks. Refuses an empty list, an unknown entry and a gateway listed twice.
 */
export function checkGateways(value: unknown, where: string, file: string): GatewayDescriptor[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new UsageError(
      `${where} in ${file} must be a list of gateways in the order you prefer them, e.g. ${GATEWAY_EXAMPLE} (got ${JSON.stringify(value)})`,
    )
  }
  const names = GATEWAY_NAMES.map((n) => `'${n}'`).join(' or ')
  const out: GatewayDescriptor[] = []
  value.forEach((entry: unknown, i) => {
    const at = `${where}[${i}] in ${file}`
    const unknownName = (name: string) => {
      const near = closest(name, [...GATEWAY_NAMES])
      return new UsageError(
        `${at} is ${JSON.stringify(name)}, which isn't a gateway reeval knows: ${names}.${near ? ` Did you mean '${near}'?` : ''}`,
      )
    }
    let descriptor: unknown = entry
    if (typeof entry === 'string') {
      if (!isGatewayName(entry)) throw unknownName(entry)
      descriptor = { kind: entry }
    } else if (isRecord(entry) && typeof entry.kind === 'string' && !isGatewayName(entry.kind)) {
      throw unknownName(entry.kind)
    } else if (isRecord(entry) && !('kind' in entry)) {
      const keys = Object.keys(entry)
      const [name] = keys
      if (keys.length !== 1 || !isGatewayName(name)) {
        throw new UsageError(
          `${at} must be a gateway's name or a map from one name to its settings, e.g. { direct: {} } (got ${JSON.stringify(entry)})`,
        )
      }
      descriptor = { kind: name, ...(isRecord(entry[name]) ? entry[name] : {}) }
    }
    const parsed = gatewayDescriptorSchema.safeParse(descriptor)
    if (!parsed.success) {
      const kind = isRecord(descriptor) ? descriptor.kind : undefined
      throw new UsageError(
        isGatewayName(kind)
          ? `${at} isn't a valid ${gatewayHelper(kind)}: ${parsed.error.issues[0]?.message ?? 'unknown settings'} (got ${JSON.stringify(entry)})`
          : `${at} must be a gateway, e.g. direct() from 'reeval/gateway' (got ${describeValue(entry)})`,
      )
    }
    const twice = out.find((g) => g.kind === parsed.data.kind)
    if (twice?.kind === 'direct' && parsed.data.kind === 'direct') {
      if ((twice.enabled === false) !== (parsed.data.enabled === false)) {
        throw new UsageError(
          `${at} lists direct() and direct({ enabled: false }). direct() places the fallback to each provider's own key and direct({ enabled: false }) turns it off: keep one.`,
        )
      }
    }
    if (twice) {
      throw new UsageError(
        `${at} lists ${parsed.data.kind} a second time. Each gateway is listed once, where you prefer it.`,
      )
    }
    out.push(parsed.data)
  })
  const direct = out.find((g) => g.kind === 'direct')
  if (direct?.enabled === false) {
    const rest = out.filter((g) => g.kind !== 'direct')
    if (!rest.length) {
      throw new UsageError(
        `${where} in ${file} turns direct() off and lists no other gateway, so no model call has one. Add a gateway such as vercel(), or drop direct({ enabled: false }).`,
      )
    }
    return rest
  }
  return direct
    ? out.map((g) => (g.kind === 'direct' ? { kind: 'direct' } : g))
    : [...out, { kind: 'direct' }]
}

/**
 * `--suite`, then `REEVAL_SUITE`, then `defaultSuite.ci` in CI (or `.local`), then none.
 * Passing `noSuite: true` (`--no-suite`) bypasses `defaultSuite` and `REEVAL_SUITE`.
 * Setting `REEVAL_PROFILE` fails fast with a migration message.
 */
export function selectSuite(
  config: ResolvedConfig,
  flag: string | undefined,
  env = process.env,
  { noSuite = false, cloud = false } = {},
): ResolvedSuite | null {
  if (env.REEVAL_PROFILE) {
    throw new UsageError(
      'REEVAL_PROFILE was removed in favor of REEVAL_SUITE (and --suite / -s). Set REEVAL_SUITE or pass --suite <name> instead.',
    )
  }
  if (noSuite && flag) {
    throw new UsageError('--suite and --no-suite cannot both be passed.')
  }
  if (noSuite) return null
  const pick = (): [string, string] | null => {
    if (flag) return [flag, '--suite']
    if (env.REEVAL_SUITE) return [env.REEVAL_SUITE, 'REEVAL_SUITE']
    if (cloud && config.defaultSuite.cloud) return [config.defaultSuite.cloud, 'auto: cloud run']
    const ci = inCI(env)
    if (ci && config.defaultSuite.ci) return [config.defaultSuite.ci, 'auto: CI is set']
    if (!ci && config.defaultSuite.local) return [config.defaultSuite.local, 'default']
    return null
  }
  const picked = pick()
  if (!picked) return null
  const [name, reason] = picked
  const suite = config.suites[name]
  if (!suite) {
    const names = Object.keys(config.suites)
    throw new UsageError(
      `Unknown suite "${name}". ${names.length ? `Suites in ${config.file}: ${names.join(', ')}.` : `${config.file} defines no suites.`}`,
    )
  }
  const history = suite.history === false ? false : (config.suiteHistory[name] ?? undefined)
  return {
    ...suite,
    reason,
    ...(suite.budget || Object.keys(config.budget).length
      ? { budget: { ...config.budget, ...suite.budget } }
      : {}),
    ...(history !== undefined ? { history } : {}),
  }
}

/** The config with the suite's `history` in place of its own, when the suite sets one. */
export function withSuiteHistory(
  config: ResolvedConfig,
  suite: ResolvedSuite | null,
): ResolvedConfig {
  return suite?.history ? { ...config, history: suite.history } : config
}

/**
 * The config with its defaults filled in and checked; `root` is its directory, which relative
 * host paths written as data resolve against.
 */
export function resolveConfig(
  input: ReevalConfig,
  root: string,
  file: string = DEFAULT_CONFIG_FILE,
  { allowRuntimeGraders = true } = {},
): ResolvedConfig {
  const user = withHostPaths(input, root, file)
  if ('compare' in user) {
    throw new UsageError(
      `compare can't be set in ${file}: it would multiply every eval. Put it on the group or eval that asks the question.`,
    )
  }
  if ('questions' in user) {
    throw new UsageError(
      `questions can't be set in ${file}: each is about one eval's task. Put them on the group or eval they ask about; explain: { model } in ${file} sets the default model for questions.`,
    )
  }
  if ('profiles' in user) {
    throw new UsageError(`${file}: ${REMOVED_PROFILE_HINT}`)
  }
  if ('defaultProfile' in user) {
    throw new UsageError(`${file}: defaultProfile was removed in favor of defaultSuite.`)
  }
  checkOptions(user, file, CONFIG_KEYS)
  const parsedGraders =
    user.graders === undefined
      ? { data: [], planned: [], runtime: [], hasRuntime: false }
      : parseGraders(user.graders, `graders in ${file}`, allowRuntimeGraders)
  const include = user.include ?? defaultIncludeGlobs()
  if (!Array.isArray(include) || include.some((p) => typeof p !== 'string')) {
    throw new UsageError(
      `include in ${file} must be a list of glob patterns, e.g. include: ['evals/**/*.eval.ts'] (got ${JSON.stringify(include)})`,
    )
  }
  const record = user.record ?? 'ci'
  if (!RECORD.includes(record)) {
    throw new UsageError(`record in ${file} is ${oneOf(RECORD)} (got ${JSON.stringify(record)})`)
  }
  if (user.cloud !== undefined && typeof user.cloud !== 'boolean') {
    throw new UsageError(`cloud in ${file} is true or false (got ${JSON.stringify(user.cloud)})`)
  }
  if (user.provider !== undefined) checkProvider(user.provider, 'provider', file)
  const historyDefault = join(evalRoot(include), '.history')
  const history = resolveHistory(user.history, 'history', file, root, historyDefault)
  const agents = user.agents === undefined ? [DEFAULT_HARNESS] : [user.agents].flat()
  if (agents.length === 0) {
    throw new UsageError(
      `agents is an empty list in ${file}. Give at least one, e.g. agents: ${HARNESS_EXAMPLE}`,
    )
  }
  checkHarnesses(agents, file)

  const suites: Record<string, Omit<ResolvedSuite, 'reason'>> = {}
  const suiteHistory: Record<string, ResolvedHistory> = {}
  if (user.suites !== undefined) {
    if (!Array.isArray(user.suites)) {
      throw new UsageError(
        `suites in ${file} must be a list of suites from defineSuite(name, spec) (got ${JSON.stringify(user.suites)})`,
      )
    }
    user.suites.forEach((rawSuite, i) => {
      const { suite, rawHistory } = checkSuite(rawSuite, i, file, allowRuntimeGraders)
      if (suites[suite.name]) {
        throw new UsageError(
          `suites in ${file} defines "${suite.name}" more than once. Give each suite a unique name.`,
        )
      }
      suites[suite.name] = suite
      if (rawHistory !== undefined && rawHistory !== false) {
        const where = `suites.${suite.name}.history`
        suiteHistory[suite.name] = resolveHistory(
          rawHistory,
          where,
          file,
          root,
          historyDefault,
          history,
        )
      }
    })
  }

  let defaultSuite: { ci?: string; local?: string; cloud?: string } = {}
  if (user.defaultSuite !== undefined) {
    if (typeof user.defaultSuite === 'string') {
      defaultSuite = {
        ci: user.defaultSuite,
        local: user.defaultSuite,
        cloud: user.defaultSuite,
      }
    } else if (isObjectLike(user.defaultSuite)) {
      unknownKey(user.defaultSuite, ['ci', 'local', 'cloud'], 'defaultSuite', file)
      defaultSuite = {
        ...(user.defaultSuite.ci !== undefined ? { ci: user.defaultSuite.ci } : {}),
        ...(user.defaultSuite.local !== undefined ? { local: user.defaultSuite.local } : {}),
        ...(user.defaultSuite.cloud !== undefined ? { cloud: user.defaultSuite.cloud } : {}),
      }
    } else {
      throw new UsageError(
        `defaultSuite in ${file} must be a suite name or { ci?, local?, cloud? } (got ${JSON.stringify(user.defaultSuite)})`,
      )
    }
    for (const key of ['ci', 'local', 'cloud'] as const) {
      const name = defaultSuite[key]
      if (name !== undefined && !suites[name]) {
        const names = Object.keys(suites)
        throw new UsageError(
          `defaultSuite.${key} in ${file} names "${name}", which isn't a suite (${names.length ? `suites: ${names.join(', ')}` : 'it defines none'}). Add it under suites, or name one that's there.`,
        )
      }
    }
  }

  const resolved: ResolvedConfig = {
    root,
    file,
    optionKeys: Object.keys(user),
    include,
    agents,
    sandbox: user.sandbox ?? docker(),
    environment: user.environment === undefined ? [] : [user.environment].flat(),
    trials: user.trials,
    ...(user.minScore !== undefined ? { minScore: user.minScore } : {}),
    ...(user.gate !== undefined ? { gate: user.gate } : {}),
    env: user.env ?? {},
    ...(user.egress !== undefined ? { egress: user.egress } : {}),
    budget: checkBudget(user.budget, 'budget', file),
    suites,
    suiteHistory,
    defaultSuite,
    judge: resolveJudge(user.judge, file),
    capture: user.capture ?? {},
    decide: checkDecide(user.decide, file),
    timeoutMs: parseDuration(user.timeout ?? '15m'),
    snapshot: mergeSnapshot({ when: true, compress: false }, user.snapshot),
    ...(parsedGraders.data.length ? { graders: parsedGraders.data } : {}),
    ...(parsedGraders.planned.length ? { plannedGraders: parsedGraders.planned } : {}),
    ...(parsedGraders.hasRuntime ? { hasRuntimeGraders: true } : {}),
    concurrency:
      user.concurrency === undefined
        ? undefined
        : checkConcurrency(user.concurrency, `concurrency in ${file}`),
    record,
    exports: checkExports(user.exports, file),
    history,
    secrets: checkSecrets(user.secrets, file),
    debug: checkDebug(user.debug, file),
    explain: checkExplain(user.explain, file),
    gateway:
      user.gateway === undefined ? DEFAULT_GATEWAYS : checkGateways(user.gateway, 'gateway', file),
    gatewaySet: user.gateway !== undefined,
    cloud: user.cloud ?? false,
    ...(user.provider !== undefined ? { provider: user.provider } : {}),
  }
  return resolved
}

const PROVIDER_EXAMPLE = "provider: boat() (from 'reeval/provider/boat'), daytona() or vercel()"

/** A `provider`: `boat()`, `daytona()` or `vercel()`'s descriptor, checked. */
function checkProvider(value: unknown, where: string, file: string): void {
  const kind = (value as { kind?: unknown } | null)?.kind
  if (kind !== 'boat' && kind !== 'daytona' && kind !== 'vercel') {
    const sandbox = isSandboxKind(kind)
      ? ` ${String(kind)}() is a sandbox: it goes in sandbox.`
      : ''
    throw new UsageError(
      `${where} in ${file} takes a provider, ${PROVIDER_EXAMPLE} (got ${JSON.stringify(value)}).${sandbox}`,
    )
  }
  const problem =
    kind === 'boat'
      ? boatProviderProblem(value)
      : kind === 'daytona'
        ? daytonaProviderProblem(value)
        : vercelProviderProblem(value)
  if (problem) throw new UsageError(`${where} in ${file}: ${problem}`)
}

export const EXPLAIN_DEFAULTS = {
  maxInputTokens: 20_000,
  maxOutputTokens: 32_000,
} as const

function decideTimeout(timeout: Duration, file: string): number {
  try {
    return parseDuration(timeout)
  } catch (error) {
    throw new UsageError(`decide.timeout in ${file}: ${(error as Error).message}`)
  }
}

function checkDecide(decide: ReevalConfig['decide'], file: string): ResolvedConfig['decide'] {
  if (decide === undefined) return {}
  if (!isObjectLike(decide)) {
    throw new UsageError(
      `decide in ${file} must be an object like { model: '${RECOMMENDED_JUDGE_MODEL}' } (got ${JSON.stringify(decide)})`,
    )
  }
  unknownKey(decide, ['model', 'timeout'], 'decide', file)
  const { model, timeout } = decide
  if (model !== undefined && typeof model !== 'string') {
    throw new UsageError(
      `decide.model in ${file} must be a 'provider/model' string, e.g. '${RECOMMENDED_JUDGE_MODEL}' (got ${JSON.stringify(model) ?? typeof model}). An AI SDK decision model goes on the call: c.decide({ model, … }).`,
    )
  }
  if (model !== undefined) {
    const problem = checkModelString(model, `decide.model in ${file}`, [RECOMMENDED_JUDGE_MODEL])
    if (problem) throw new UsageError(problem)
  }
  return {
    ...(model !== undefined ? { model } : {}),
    ...(timeout !== undefined ? { timeoutMs: decideTimeout(timeout, file) } : {}),
  }
}

function checkExplain(explain: ReevalConfig['explain'], file: string): ResolvedConfig['explain'] {
  if (explain === undefined) return { ...EXPLAIN_DEFAULTS }
  if (typeof explain !== 'object' || explain === null) {
    throw new UsageError(
      `explain in ${file} must be an object like { model: 'google/gemini-3.8-flash' } (got ${JSON.stringify(explain)})`,
    )
  }
  unknownKey(
    explain,
    ['model', 'instructions', 'maxInputTokens', 'maxOutputTokens'],
    'explain',
    file,
  )
  const {
    model,
    instructions,
    maxInputTokens = EXPLAIN_DEFAULTS.maxInputTokens,
    maxOutputTokens = EXPLAIN_DEFAULTS.maxOutputTokens,
  } = explain
  if (typeof model === 'string') {
    const problem = checkModelString(model, `explain.model in ${file}`, [`google/${model}`])
    if (problem) throw new UsageError(problem)
  } else if (model !== undefined && !(isObjectLike(model) && model.kind === 'fake-explain')) {
    throw new UsageError(
      `explain.model in ${file} must be a 'provider/model' string, e.g. 'google/gemini-3.8-flash' (got ${JSON.stringify(model)})`,
    )
  }
  if (instructions !== undefined && typeof instructions !== 'string') {
    throw new UsageError(
      `explain.instructions in ${file} must be a string (got ${JSON.stringify(instructions)})`,
    )
  }
  if (!(Number.isInteger(maxInputTokens) && maxInputTokens >= 1000)) {
    throw new UsageError(
      `explain.maxInputTokens in ${file} must be a whole number of at least 1000 (got ${maxInputTokens})`,
    )
  }
  if (!(Number.isInteger(maxOutputTokens) && maxOutputTokens >= 500)) {
    throw new UsageError(
      `explain.maxOutputTokens in ${file} must be a whole number of at least 500 (got ${maxOutputTokens})`,
    )
  }
  return {
    ...explain,
    maxInputTokens,
    maxOutputTokens,
  }
}

/** Runs whose local debug data `.reeval/debug` keeps, and the trace buffer per trial. */
export const DEBUG_DEFAULTS = { keep: 20, traceBufferMb: 8 } as const

function checkDebug(debug: ReevalConfig['debug'], file: string): ResolvedConfig['debug'] {
  if (debug === undefined) {
    return { keep: DEBUG_DEFAULTS.keep, traceBufferBytes: DEBUG_DEFAULTS.traceBufferMb * 2 ** 20 }
  }
  if (typeof debug !== 'object' || debug === null) {
    throw new UsageError(
      `debug in ${file} must be an object like { keep: 20, traceBufferMb: 8 } (got ${JSON.stringify(debug)})`,
    )
  }
  unknownKey(debug, ['keep', 'traceBufferMb'], 'debug', file)
  const { keep = DEBUG_DEFAULTS.keep, traceBufferMb = DEBUG_DEFAULTS.traceBufferMb } = debug
  if (!(Number.isInteger(keep) && keep >= 1)) {
    throw new UsageError(
      `debug.keep in ${file} must be a whole number of at least 1 (got ${JSON.stringify(keep)})`,
    )
  }
  if (!(typeof traceBufferMb === 'number' && traceBufferMb > 0)) {
    throw new UsageError(
      `debug.traceBufferMb in ${file} must be a number of megabytes above 0 (got ${JSON.stringify(traceBufferMb)})`,
    )
  }
  return { keep, traceBufferBytes: Math.round(traceBufferMb * 2 ** 20) }
}

function checkExports(value: unknown, file: string): ExportFormat[] {
  if (value === undefined) return []
  const formats = Object.keys(EXPORTERS)
  if (!Array.isArray(value) || value.some((f) => !formats.includes(f))) {
    throw new UsageError(
      `exports in ${file} is a list of ${oneOf(formats)}, e.g. exports: ['atif'] (got ${JSON.stringify(value)})`,
    )
  }
  return [...new Set(value as ExportFormat[])]
}

function checkSecrets(secrets: ReevalConfig['secrets'], file: string): ResolvedConfig['secrets'] {
  if (secrets === undefined) return { unbrokered: 'warn' }
  if (typeof secrets !== 'object' || secrets === null) {
    throw new UsageError(
      `secrets in ${file} must be an object like { unbrokered: 'error' } (got ${JSON.stringify(secrets)})`,
    )
  }
  unknownKey(secrets, ['unbrokered'], 'secrets', file)
  const unbrokered = secrets.unbrokered ?? 'warn'
  if (unbrokered !== 'warn' && unbrokered !== 'error') {
    throw new UsageError(
      `secrets.unbrokered in ${file} is 'warn' or 'error' (got ${JSON.stringify(unbrokered)})`,
    )
  }
  return { unbrokered }
}

export type Capacity = {
  cpus: number
  memoryBytes: number
  /** A pooled provider's trials at once, which its machines run, not the host. */
  trials?: number
}

export const hostCapacity = (): Capacity => ({
  cpus: availableParallelism(),
  memoryBytes: totalmem(),
})

/**
 * Trials mostly wait on a model, so the default is 8, but no more than one per CPU or per GB
 * of memory where the sandboxes run (the Docker VM, under Docker Desktop): an idle agent
 * container takes about 300 MB, and the rest is headroom for what the agent runs. A pooled
 * provider's machines run its trials, so its `trials` is the default instead.
 */
export function defaultConcurrency({ cpus, memoryBytes, trials }: Capacity): number {
  if (trials) return Math.max(1, trials)
  return Math.max(1, Math.min(8, cpus, Math.floor(memoryBytes / 1e9)))
}

function checkConcurrency(value: unknown, where: string): number {
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value
  if (typeof n !== 'number' || !Number.isInteger(n) || n < 1) {
    throw new UsageError(`${where} must be a whole number of at least 1 (got ${String(value)})`)
  }
  return n
}

/** `--concurrency`, then `REEVAL_CONCURRENCY`, then `concurrency` in the config, or undefined. */
export function givenConcurrency(
  config: ResolvedConfig,
  flag: string | undefined,
  env = process.env,
): number | undefined {
  if (flag !== undefined) return checkConcurrency(flag, '--concurrency')
  if (env.REEVAL_CONCURRENCY) return checkConcurrency(env.REEVAL_CONCURRENCY, 'REEVAL_CONCURRENCY')
  return config.concurrency
}

/** {@link givenConcurrency}, else the default for `capacity`. */
export async function resolveConcurrency(
  config: ResolvedConfig,
  flag: string | undefined,
  capacity: () => Promise<Capacity>,
  env = process.env,
): Promise<number> {
  return givenConcurrency(config, flag, env) ?? defaultConcurrency(await capacity())
}

function resolveJudge(
  judge: ReevalConfig['judge'] | undefined,
  file: string,
  path = 'judge',
): ResolvedConfig['judge'] {
  judge ??= {}
  const problem = judgeProblem(judge, { at: 'config', path, file })
  if (problem) throw new UsageError(problem)
  return judge
}

/** Host variables that required `env` secrets read, as `[sandbox name, host name]`. */
export function secretSources(env: EnvVars): Array<[string, string]> {
  return Object.entries(env).flatMap(
    ([name, value]): Array<[string, string]> =>
      isSecret(value) && !value.optional ? [[name, value.from ?? name]] : [],
  )
}

/** The model that answers what each eval asks: `explain.model` only, never the judge's. */
export const explainModelOf = (config: ResolvedConfig): string | FakeExplainModel | undefined =>
  config.explain.model

/** The run's judge model from config. */
export function runJudgeModel(config: ResolvedConfig) {
  return config.judge.model
}

/** The gateway a model the run calls itself goes through, as the plan resolves it. */
function runModelGateway(config: ResolvedConfig, model: string | FakeJudgeModel, judge = false) {
  const pin = judge ? config.judge.gateway : undefined
  return modelGatewayOrNone(model, pin, gatewayScope(config))
}

/** A judge a trial resolves: its `'provider/model'` and the gateway its calls go through. */
export type PlannedJudge = NonNullable<TrialMeta['judge']>

type CredentialOptions = {
  harnesses?: Agent[]
  /** The `'provider/model'`s that answer questions. */
  questionModels?: string[]
  /** The judges the planned trials resolve, each with the gateway it goes through. */
  judges?: PlannedJudge[]
  /** The planned trials' sandboxes, whose accounts some read a key for. */
  sandboxes?: readonly SandboxDescriptor[]
}

/**
 * Names the environment variables the run's providers need but don't have: the agents it
 * plans (default: the config's), the run's judge and the judges its trials resolve, the models
 * that answer questions, `decide.model`, and required config secrets.
 */
export function missingCredentials(
  config: ResolvedConfig,
  env = process.env,
  options: CredentialOptions = {},
): string[] {
  return neededCredentials(config, options)
    .filter(({ names }) => !names.some((k) => env[k]))
    .map(({ line }) => line)
}

/**
 * Each credential the run needs, as `missingCredentials` names it, whether it's set or not:
 * `names` are the variables any one of which provides it.
 */
export function neededCredentials(
  config: ResolvedConfig,
  options: CredentialOptions = {},
): Credential[] {
  const needed: Credential[] = []
  const add = (names: string[], line: string, cloudSets?: true) => {
    if (!needed.some((n) => n.line === line)) {
      needed.push({ names, line, ...(cloudSets && { cloudSets }) })
    }
  }
  for (const s of options.sandboxes ?? []) {
    for (const c of sandboxKind(s).credentials?.(s) ?? []) add(c.names, c.line, c.cloudSets)
  }
  // A harness that takes any one of several keys (Claude Code's API key or subscription token)
  // names them all.
  for (const names of (options.harnesses ?? config.agents).map(harnessCredentials)) {
    if (names.length) add(names, names.join(' or '))
  }
  const judge = runJudgeModel(config)
  const models = [
    ...(typeof judge === 'string'
      ? [
          {
            model: judge,
            gateway: runModelGateway(config, judge, true),
            what: 'the judge model',
          },
        ]
      : []),
    ...(options.judges ?? []).map((j) => ({ ...j, what: 'the judge model' })),
    ...(options.questionModels ?? []).map((model) => ({
      model,
      gateway: runModelGateway(config, model),
      what: 'questions',
    })),
    ...(config.decide.model !== undefined
      ? [
          {
            model: config.decide.model,
            gateway: runModelGateway(config, config.decide.model),
            what: 'decide.model',
          },
        ]
      : []),
  ]
  const named = new Set<string>()
  for (const { model, gateway, what } of models) {
    if (gateway === 'vertex') {
      const gateways = gatewayScope(config).gateways
      const hasProject = gateways.some((g) => g.kind === 'vertex' && g.project)
      if (!hasProject) {
        add([VERTEX_PROJECT_ENV], `${VERTEX_PROJECT_ENV} (for vertex()) for ${what}, "${model}"`)
      }
      continue
    }
    const keys = judgeCredentials(model, gateway)
    const once = `${keys.join(' ')}\0${model}`
    if (named.has(once)) continue
    named.add(once)
    add(keys, `${modelKeyOptions(model, gateway)} for ${what}, "${model}"`)
  }
  for (const [name, from] of secretSources(config.env)) {
    add([from], from === name ? name : `${from} (for ${name})`)
  }
  return needed
}

/**
 * Keys the run sends in request headers (the agents' credentials, the run's and trials' judges'
 * the questions' models' and `decide.model`'s) whose value has whitespace or a control character in it, with where
 * the first one is: a key pasted from a wrapped terminal line picks up a line break, and the agent
 * then hangs on a request it can't send rather than failing to authenticate.
 */
export function malformedCredentials(
  config: ResolvedConfig,
  env = process.env,
  options: {
    harnesses?: Agent[]
    questionModels?: string[]
    judges?: PlannedJudge[]
  } = {},
): string[] {
  // The key each harness authenticates with: the first of its keys that's set.
  const names = (options.harnesses ?? config.agents).flatMap(
    (h) => harnessCredentials(h).find((name) => env[name]) ?? [],
  )
  const judge = runJudgeModel(config)
  if (judge !== undefined) {
    names.push(...judgeCredentials(judge, runModelGateway(config, judge, true)))
  }
  for (const { model, gateway } of options.judges ?? []) {
    names.push(...judgeCredentials(model, gateway))
  }
  for (const model of [...(options.questionModels ?? []), config.decide.model ?? []].flat()) {
    names.push(...judgeCredentials(model, runModelGateway(config, model)))
  }
  return [...new Set(names)].flatMap((name) => {
    const at = badCharacterAt(env[name] ?? '')
    return at ? [`${name} (character ${at})`] : []
  })
}
