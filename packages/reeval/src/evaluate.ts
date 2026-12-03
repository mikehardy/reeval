import { dirname } from 'node:path'
import { bestOfCell } from './best-of.ts'
import { caseEvalName, caseKeys } from './cases.ts'
import { declarationProblem } from './contract/declaration.ts'
import type {
  DeclarationTree,
  DeclaredFamily,
  DeclaredGroup,
  DeclaredMode,
  DeclaredNode,
  DeclaredSource,
} from './declaration.ts'
import {
  collectingFile,
  declarePlanned,
  getConfigGraders,
  getRunContext,
  registerGroup,
  registerTest,
  type TestOptions,
} from './engine/runtime.ts'
import { inCI } from './env.ts'
import {
  callerDir,
  environmentFrom,
  environmentPaths,
  type MissingHostFile,
  sandboxPaths,
} from './environment.ts'
import { UsageError } from './errors.ts'
import { badEvalId, fileEvalId, legacyCaseEvalName } from './eval-id.ts'
import { bodyHash, caseJson } from './eval-source.ts'
import { builtinFromData } from './grade/builtins.ts'
import { type GraderDef, graderDef, graderList } from './grade/define.ts'
import { evalId, relativeFile } from './ids.ts'
import { environmentInputs } from './inputs.ts'
import { isObjectLike } from './object.ts'
import { checkOptions, matchesTags, refuseIllegalCompare, sandboxProvider } from './options.ts'
import { type OracleDef, oracleList, oracleMeta } from './oracle/define.ts'
import { type PlannedEval, planEval } from './plan-eval.ts'
import { maskedVariables, redactSecrets } from './redact.ts'
import { sandboxKind } from './sandbox/kinds.ts'
import { suiteMatchesEvalName, suiteMatchesFile } from './suite.ts'
import { type Grading, runTrial } from './trial/index.ts'
import type {
  Case,
  CaseEvalSpec,
  CaseFn,
  CaseOptions,
  Environment,
  EnvironmentData,
  EnvironmentListData,
  EvalFn,
  EvalOptions,
  EvalOptionsData,
  EvalPlan,
  EvalSpec,
  GroupOptions,
  RunContext,
} from './types.ts'
import type { CaseWhere } from './where.ts'

/** `name` is as it's shown, masked; `given` is as the file wrote it. */
type Declaring = { name: string; given: string; options: GroupOptions; node: DeclaredGroup }

// The groups enclosing the code being collected. The collector runs a nested group's callback
// after its parent's callback has returned, so each group captures its parents when declared.
let groupStack: Declaring[] = []

/** Each eval file's declarations as `evaluate` and `group` were called, and each eval's body by id. */
const trees = new Map<string, DeclarationTree>()
const bodies = new Map<string, EvalFn>()

/** Clears declaration state between worker files or conformance collects. */
export function resetDeclarationCollector(): void {
  groupStack = []
  trees.clear()
  bodies.clear()
  declared.clear()
  givenPaths.clear()
  families.clear()
  const g = globalThis as Record<symbol, object[] | undefined>
  g[Symbol.for('reeval.defined')] = []
}

/** What the file being collected has declared so far. */
export function declaredTree(file: string): DeclarationTree | undefined {
  return trees.get(file)
}

/** An eval's body, by the id its declaration names. */
export const declaredBody = (id: string): EvalFn | undefined => bodies.get(id)

/** Options as the tree holds them; from TypeScript they may still hold function forms. */
const data = (options: EvalOptions) => options as EvalOptionsData

function declare(node: DeclaredNode): void {
  const parent = groupStack.at(-1)?.node
  if (parent) return void parent.children.push(node)
  const file = collectingFile() ?? ''
  const tree = trees.get(file) ?? { children: [] }
  trees.set(file, tree)
  tree.children.push(node)
}

const missingIn =
  (where: string): MissingHostFile =>
  (field, full) => {
    throw new UsageError(
      `${field} in ${where}: ${full} doesn't exist. Paths are relative to the file that declares it.`,
    )
  }

/**
 * The options with a `sandbox` written as data given absolute host paths against `base`, the
 * eval file, as `docker()` and `fakeSandbox()` resolve theirs against the file that calls them.
 */
function withPaths<T extends GroupOptions>(
  options: T,
  where: string,
  base = callerDir() ?? process.cwd(),
): T {
  if (typeof options !== 'object' || options === null || !('sandbox' in options)) return options
  return { ...options, sandbox: sandboxPaths(options.sandbox, base, 'sandbox', missingIn(where)) }
}

/** `(name, fn)`, `(name, options, fn)` as in Vitest, or `(name, fn, options)`. */
function splitArgs<F extends (...args: never[]) => unknown>(
  what: string,
  name: string,
  a: EvalOptions | F | undefined,
  b: EvalOptions | F | undefined,
): [EvalOptions, F] {
  if (typeof a === 'function' && typeof b === 'function') {
    throw new UsageError(
      `${what}("${name}") got two functions. Options must be a plain object; helpers such as secret are only available in defineConfig and defineEnvironment callbacks. Put the secret in an environment (environment: …) or in the config's env.`,
    )
  }
  if (typeof a === 'function') return [(b as EvalOptions | undefined) ?? {}, a]
  if (typeof b === 'function') return [(a as EvalOptions | undefined) ?? {}, b]
  throw new UsageError(
    what === 'group'
      ? `group("${name}") has no function. Pass the group's body, e.g. group("${name}", () => { … }).`
      : `${what}("${name}") has no function. Pass the eval's body, e.g. ${what}("${name}", async (c) => { … }).`,
  )
}

type GroupFn = {
  <N extends number = number>(name: string, fn: () => void, options?: GroupOptions<N>): void
  <N extends number = number>(name: string, options: GroupOptions<N>, fn: () => void): void
}

/** `evaluate.only` / `group.only` — used only on the Python and conformance declaration-tree path. */
function checkOnly(mode: DeclaredMode, what: string): void {
  if (mode !== 'only' || !inCI()) return
  const error = new Error(`${what}.only isn't allowed in CI`)
  error.name = 'OnlyInCiError'
  throw error
}

/** Each name path as its file wrote it, by kind and the path it's shown as. */
const givenPaths = new Map<string, string>()

/**
 * `name` as it's declared, recorded and shown: masked as everything reeval writes is, so the
 * eval's id, its artifact directory and every view hold no secret. Two names that mask to the
 * same name are refused rather than numbered: the id is the key history, compare and query
 * group trials by across runs, and a number would depend on the order of the declarations.
 */
function shownName(
  kind: 'eval' | 'group' | 'todo',
  name: string,
  hint = '',
  label?: string,
): string {
  const shown = redactSecrets(name)
  const path = [...groupStack.map((g) => g.name), shown]
  const given = [...groupStack.map((g) => g.given), name].join('\0')
  // A todo is an eval entry under its id, so it and an eval share one name.
  const key = [collectingFile() ?? '', kind === 'group' ? 'group' : 'eval', ...path].join('\0')
  const earlier = givenPaths.get(key)
  if (earlier !== undefined && earlier !== given) {
    if (label) {
      throw new UsageError(
        `${label} names a secret, and its masked name is another case's in this eval:${hint}`,
      )
    }
    const what = kind === 'group' ? 'group' : kind === 'todo' ? 'evaluate.todo' : 'evaluate'
    throw new UsageError(
      `${what}("${path.join(' › ')}") names a secret, and its masked name is another ${kind === 'group' ? 'group' : 'eval'}'s in this file: name it without the secret.${hint}`,
    )
  }
  givenPaths.set(key, given)
  return shown
}

/**
 * A note naming the variables whose values masked part of an eval's name: unlike a credential
 * shape, a value is masked only where the variable holds it, so the eval's id differs elsewhere.
 */
function maskedNote(names: string[]): string | undefined {
  const vars = [...new Set(names.flatMap((n) => maskedVariables(n)))]
  if (!vars.length) return undefined
  return `name masked: it holds the value of ${vars.join(', ')}, so its id differs where ${vars.length === 1 ? 'that variable has' : 'those variables have'} another value`
}

const defineGroup =
  (mode: DeclaredMode): GroupFn =>
  (given: string, a?: GroupOptions | (() => void), b?: GroupOptions | (() => void)) => {
    checkOnly(mode, 'group')
    const name = shownName('group', given)
    const [written, fn] = splitArgs<() => void>('group', name, a, b)
    const options = withPaths(written, `group("${name}")`)
    checkOptions(options, `group("${name}")`)
    const node: DeclaredGroup = { type: 'group', name, mode, options: data(options), children: [] }
    declare(node)
    const stack = [...groupStack, { name, given, options, node }]
    registerGroup(name, mode, () => {
      const outer = groupStack
      groupStack = stack
      try {
        fn()
      } finally {
        groupStack = outer
      }
    })
  }

/**
 * A placeholder, `evaluate.todo` or `group.todo`: one eval entry that never runs, counted as
 * skipped and shown as todo. The enclosing groups' tags filter it as they do an eval.
 */
function registerTodo(given: string) {
  const name = shownName('todo', given)
  declare({ type: 'todo', name })
  const ctx = getRunContext()
  const file = collectingFile()
  const tags = [...new Set(groupStack.flatMap((g) => g.options.tags ?? []))]
  const fullName = [...groupStack.map((g) => g.name), name].join(' > ')
  if (
    ctx.suite?.files?.length &&
    file &&
    !suiteMatchesFile(relativeFile(ctx.config.root, file), ctx.suite.files)
  ) {
    return
  }
  if (
    ctx.suite?.evals?.length &&
    !suiteMatchesEvalName(name, ctx.suite.evals) &&
    !suiteMatchesEvalName(fullName, ctx.suite.evals)
  ) {
    return
  }
  if (matchesTags(tags, ctx.tags)) registerTest(name, { mode: 'todo' }, async () => {})
}

/**
 * `N` is `trials.bestOf` as written, so an even or fractional literal is a type error. With
 * `cases`, the body takes the trial and its case, typed from the list.
 */
type EvaluateFn = {
  <const T, N extends number = number>(
    name: string,
    options: EvalOptions<N> & CaseOptions<T>,
    fn: CaseFn<T>,
  ): void
  <const T, N extends number = number>(
    name: string,
    fn: CaseFn<T>,
    options: EvalOptions<N> & CaseOptions<T>,
  ): void
  <N extends number = number>(name: string, fn: EvalFn, options?: EvalOptions<N>): void
  <N extends number = number>(name: string, options: EvalOptions<N>, fn: EvalFn): void
}

/**
 * The evals declared so far, by id, with their name paths and whether each is a family's case,
 * so a second id is refused.
 */
const declared = new Map<string, { path: string[]; inFamily: boolean }>()

/** The pooled families declared so far, by id: their name path, length and the cases seen. */
const families = new Map<string, { path: string[]; cases: number; seen: Set<number> }>()

/** Two name paths with one id differ only where a name holds the ` › ` the id joins them with. */
const separatorHint = (path: string[], earlier: string[]) =>
  path.length === earlier.length
    ? ''
    : ` " › " joins the group and eval names in an eval's id, so a name containing it can be a grouped eval's id.`

/** A run's facts name an eval and a family alike by id, so an eval can't take a family's. */
const namedLikeFamily = (eval_: string[], family: string[]) =>
  new UsageError(
    `evaluate("${eval_.join(' › ')}") has the same id as evaluate("${family.join(' › ')}") with cases in this file. Give one of them another name.${separatorHint(eval_, family)}`,
  )

function checkUnique(
  where: string,
  groups: string[],
  name: string,
  hint: string,
  inFamily: boolean,
): void {
  const path = [...groups, name]
  const id = evalId(collectingFile() ?? '', path)
  const earlier = declared.get(id)
  if (earlier) {
    throw new UsageError(
      `${where} is declared twice in this file. Each eval needs its own name, or its trials are merged into one eval.${hint}${separatorHint(path, earlier.path)}`,
    )
  }
  const family = inFamily ? undefined : families.get(id)
  if (family) throw namedLikeFamily(path, family.path)
  declared.set(id, { path, inFamily })
}

/**
 * A family's cases pool by its id, the groups and the template, so each case may be declared
 * once and every case must agree on the list's length.
 */
function checkFamily(groups: string[], family: DeclaredFamily): void {
  const path = [...groups, family.name]
  const id = evalId(collectingFile() ?? '', path)
  const earlier = families.get(id)
  if (!earlier) {
    const plain = declared.get(id)
    if (plain && !plain.inFamily) throw namedLikeFamily(plain.path, path)
    families.set(id, { path, cases: family.cases, seen: new Set([family.case]) })
    return
  }
  if (
    earlier.path.length !== path.length ||
    earlier.cases !== family.cases ||
    earlier.seen.has(family.case)
  ) {
    throw new UsageError(
      `evaluate("${path.join(' › ')}") with cases is declared twice in this file. Each eval needs its own name, or their cases are pooled into one. Give each its own name.${separatorHint(path, earlier.path)}`,
    )
  }
  earlier.seen.add(family.case)
}

function register(
  mode: DeclaredMode,
  given: string,
  own: EvalOptions,
  fn: EvalFn,
  source: DeclaredSource,
  hint = '',
  givenFamily?: DeclaredFamily,
  named: Named = {},
  grading?: Grading,
  oracles?: OracleDef[],
): void {
  prepare(
    mode,
    given,
    own,
    fn,
    source,
    hint,
    givenFamily,
    undefined,
    named,
    grading,
    oracles,
  ).commit()
}

/** How a one-eval file's eval is named in messages, and why it's skipped. */
type Named = { label?: string; skipReason?: string }

/** An eval planned but not yet registered: `commit` registers its tests. */
type Prepared = { planned: PlannedEval; commit: () => void }

/** A grader's `env` runs on this machine, so a run that places its sandboxes elsewhere refuses it. */
function refuseOffMachineGraders(grading: Grading | undefined, run: RunContext, where: string) {
  const grader = grading?.graders.find((g) => g.run.kind === 'code' && g.run.env)
  if (!grader) return
  const provider = run.config.provider
  if (!provider && run.placement !== 'cloud') return
  const elsewhere = provider ? `on ${provider.kind}()` : 'in the cloud'
  throw new UsageError(
    `defineGrader("${grader.name}") on ${where} has env, whose sandbox runs on this machine, and this run's sandboxes are ${elsewhere}. A grader's env doesn't run there yet: run it without ${provider ? 'provider' : 'the cloud'}, or drop env.`,
  )
}

/** Refuses a judge grader with no model of its own on a trial whose eval has no judge model. */
function checkJudgeModels(
  grading: Grading,
  tests: NonNullable<ReturnType<typeof planEval>['tests']>,
  where: string,
): void {
  const unmodeled = grading.graders.find((g) => g.run.kind === 'judge' && !g.run.models)
  if (!unmodeled || tests.every((t) => !t.spec || t.spec.judge.model !== undefined)) return
  throw new UsageError(
    `${where}: judge grader ${unmodeled.name} has no model. Set judge: { model: 'typesafe-ai/jev-1.14.0' } in ${getRunContext().config.file}, on the group or eval, or give the grader model.`,
  )
}

function prepare(
  mode: DeclaredMode,
  given: string,
  own: EvalOptions,
  fn: EvalFn,
  source: DeclaredSource,
  hint = '',
  givenFamily?: DeclaredFamily,
  where?: CaseWhere,
  named: Named = {},
  grading?: Grading,
  oracles?: OracleDef[],
): Prepared {
  const name = shownName(
    'eval',
    given,
    givenFamily ? ' Give each case a key that holds no secret.' : '',
    named.label,
  )
  const family = givenFamily && { ...givenFamily, name: redactSecrets(givenFamily.name) }
  const groups = groupStack.map((g) => g.name)
  if (family) checkFamily(groups, family)
  checkUnique(
    named.label ?? `evaluate("${[...groups, name].join(' › ')}")`,
    groups,
    name,
    hint,
    !!family,
  )
  const body = `b${bodies.size + 1}`
  bodies.set(body, fn)
  const asData = grading?.graders.flatMap((g) => (g.builtin?.data ? [g.builtin.data] : []))
  declare({
    type: 'eval',
    name,
    mode,
    options: data(own),
    body,
    source,
    ...(family ? { family } : {}),
    ...(asData?.length && asData.length === grading?.graders.length ? { graders: asData } : {}),
  })
  const run = getRunContext()
  const graders = withDefaultGraders(grading?.graders ?? [], run)
  const graded = graders.length ? { graders, item: grading?.item ?? { key: '' } } : undefined
  if (oracles?.length) {
    const graderNames = new Set(graders.map((g) => g.name))
    const label = named.label ?? `evaluate("${[...groups, name].join(' › ')}")`
    for (const o of oracles) {
      if (o.expect === 'pass') continue
      const missing = o.expect.fail.filter((g) => !graderNames.has(g))
      if (missing.length) {
        const have = graders.length
          ? ` (this eval has: ${graders.map((g) => g.name).join(', ')})`
          : ' (this eval has no graders)'
        throw new UsageError(
          `oracle "${o.name}" in ${label}: expect.fail names "${missing[0]}", which isn't one of this eval's graders${have}.`,
        )
      }
    }
  }
  refuseOffMachineGraders(
    graded,
    run,
    named.label ?? `evaluate("${[...groups, name].join(' › ')}")`,
  )
  const planned = planEval(
    {
      name,
      mode,
      groups: groupStack.map(({ name, options }) => ({ name, options })),
      options: own,
      source,
      ...(family ? { family } : {}),
      ...(where ? { where } : {}),
      ...(named.label ? { label: named.label } : {}),
      ...(named.skipReason ? { skipReason: named.skipReason } : {}),
      ...(oracles?.length
        ? {
            oracles: oracles.map((o) => ({
              ...oracleMeta(o),
              ...(o.timeoutMs !== undefined ? { timeoutMs: o.timeoutMs } : {}),
            })),
          }
        : {}),
    },
    {
      ...run,
      file: collectingFile(),
      order: registered,
      ...(run.placement && { target: run.placement }),
    },
  )
  if (graded && planned.tests) checkJudgeModels(graded, planned.tests, named.label ?? name)
  if (planned.tests) {
    const note = maskedNote([...groupStack.map((g) => g.given), given])
    if (note) {
      for (const notes of new Set(planned.tests.map((t) => t.trial.plan.notes))) notes.push(note)
    }
    const listed = graders.map((g) => ({
      name: g.name,
      kind: g.builtin ? ('builtin' as const) : g.run.kind,
      weight: g.weight,
      required: g.required,
      ...(!g.score && (g.run.kind === 'judge' || (g.builtin && g.builtin.kind !== 'observed'))
        ? { recordsOnly: true as const }
        : {}),
    }))
    if (listed.length) for (const t of planned.tests) t.trial.plan.graders = listed
    registered++
  }
  const commit = () => {
    declarePlanned(planned.harnesses, planned.traits)
    if (!planned.tests) return
    const bestOfCells = new Map<string, ReturnType<typeof bestOfCell>>()
    const graderSandboxes = [...new Set(graded?.graders.map((g) => g.run))].flatMap((run) =>
      run.kind === 'code' && run.env
        ? [{ grader: run.names[0] as string, sandbox: run.env.sandbox }]
        : [],
    )
    for (const { name: testName, spec, ...options } of planned.tests) {
      const { cell, n, bestOf } = options.trial
      let hooks: Pick<TestOptions, 'ready' | 'settled'> = {}
      // A resumed run's completed trials are skipped, but still settle their place in the cell.
      if (bestOf !== undefined) {
        const of = bestOfCells.get(cell.key) ?? bestOfCell(bestOf)
        bestOfCells.set(cell.key, of)
        hooks = of(n)
      }
      const test: TestOptions = { ...options, ...hooks }
      if (spec && getRunContext().inputs) {
        const { root } = getRunContext().config
        const found = environmentInputs(spec.environment.layers, spec.sandbox, root)
        const { trial } = options
        const warnings = [...new Set([...trial.plan.warnings, ...found.warnings])]
        test.trial = { ...trial, plan: { ...trial.plan, warnings }, inputs: found.inputs }
      }
      if (spec && graderSandboxes.length)
        test.trial = { ...options.trial, ...test.trial, graderSandboxes }
      const readCap = spec && sandboxKind(spec.sandbox).trialCap?.(spec.sandbox)
      if (spec && test.gate && readCap) {
        const gate = { ...test.gate, limits: { ...test.gate.limits } }
        const before = test.ready
        test.gate = gate
        test.ready = async () => {
          const { config, runId } = getRunContext()
          const cap = await readCap({ harness: spec.agent, root: config.root, runId })
          const key = `sandbox:${sandboxProvider(spec.sandbox)}`
          if (cap && gate.limits[key]) gate.limits[key] = Math.min(gate.limits[key], cap)
          return before ? before() : true
        }
      }
      const oracleDef =
        spec?.oracle && oracles ? oracles.find((o) => o.name === spec.oracle?.name) : undefined
      const oracleRun = oracleDef ? { def: oracleDef, item: grading?.item } : undefined
      registerTest(
        testName,
        test,
        spec ? (handle) => runTrial(spec, fn, handle, graded, oracleRun) : async () => {},
      )
    }
  }
  return { planned, commit }
}

/**
 * An eval's graders under the config's and then the suite's: a grader replaces one of the same
 * name before it.
 */
export function withDefaultGraders(
  own: readonly GraderDef[],
  run: Pick<RunContext, 'config' | 'suite'>,
): GraderDef[] {
  const live = getConfigGraders()
  const defaults = live.length
    ? live.map((g) => graderDef(g)).filter((d): d is GraderDef => d !== undefined)
    : [...(run.config.graders ?? []), ...(run.suite?.graders ?? [])].map(
        (d) => graderDef(builtinFromData(d, "the config's graders")) as GraderDef,
      )
  return [...defaults, ...own].filter(
    (g, i, all) => !all.slice(i + 1).some((h) => h.name === g.name),
  )
}

/** Evals registered so far in this worker, for the scheduler's tie-break. */
let registered = 0

const defineEvaluate =
  (mode: DeclaredMode, declared?: DeclaredSource, legacyCaseNames = false): EvaluateFn =>
  (name: string, a?: unknown, b?: unknown) => {
    checkOnly(mode, 'evaluate')
    const shown = redactSecrets(name)
    const [written, fn] = splitArgs<EvalFn>('evaluate', shown, a as EvalOptions, b as EvalOptions)
    const where = `evaluate("${shown}")`
    if (isObjectLike(written) && 'where' in written && !('cases' in written)) {
      throw new UsageError(
        `${where} sets where without cases. where picks case-and-environment pairs; to drop an environment, leave it out of environment.`,
      )
    }
    if (isObjectLike(written) && 'cases' in written) {
      return registerCases(
        mode,
        name,
        written as EvalOptions & CaseOptions<unknown>,
        fn,
        where,
        undefined,
        undefined,
        undefined,
        legacyCaseNames,
      )
    }
    register(
      mode,
      name,
      withPaths(written, where),
      fn,
      declared ?? { body: bodyHash(fn, where, collectingFile()) },
    )
  }

/**
 * An eval with `cases`: each case plans as an entry of its own named for the eval, which the
 * record folds back into the eval. Two or more cases pool into one pass rate and, with
 * `compare`, one lift paired by case.
 */
function registerCases(
  mode: DeclaredMode,
  name: string,
  written: EvalOptions & CaseOptions<unknown>,
  fn: EvalFn | CaseFn<unknown>,
  where: string,
  label?: (key: string) => string,
  skipReason?: string,
  base?: string,
  legacyCaseNames = false,
  graders?: GraderDef[],
  oracles?: OracleDef[],
): void {
  const { cases, where: pick, ...rest } = written
  if (!Array.isArray(cases)) {
    throw new UsageError(
      `cases in ${where} must be a list (got ${typeof cases}), e.g. cases: [{ key: 'users' }, { key: 'posts' }].`,
    )
  }
  if (cases.length === 0) {
    throw new UsageError(`cases in ${where} is an empty list. Give at least one case.`)
  }
  if (pick !== undefined && typeof pick !== 'function') {
    throw new UsageError(
      `where in ${where} must be a function from a case and an environment to true or false, e.g. where: ({ case: item, environment }) => item.stacks.includes(environment.traits.stack).`,
    )
  }
  if (isObjectLike(rest.trials) && 'bestOf' in rest.trials) {
    throw new UsageError(
      `${where} has cases, so it can't take trials: { bestOf }: best-of stops each cell on its own, and the cases pool over the runs. Set a fixed count, e.g. trials: 3.`,
    )
  }
  const keys = caseKeys(cases, where)
  // Keys as they're shown and recorded: in the plan's notes and the pairs `where` leaves out.
  const shownKeys = keys.map((k) => redactSecrets(k))
  const own = withPaths(rest as EvalOptions, where, base)
  checkOptions(own, where)
  const file = collectingFile()
  const body = bodyHash(fn, where, file)
  const prepared = (cases as Case[]).map((item, i) => {
    const key = shownKeys[i] as string
    const family = { name, case: i, cases: cases.length }
    const source = { body, caseJson: caseJson(item, `${where} case "${key}"`, file) }
    const run: EvalFn = (c) => (fn as CaseFn<unknown>)(c, item)
    const picks = pick ? { label: where, key, item, where: pick } : undefined
    const member = legacyCaseNames
      ? legacyCaseEvalName(name, keys[i] as string)
      : caseEvalName(name, keys[i] as string)
    const named = { ...(label ? { label: label(key) } : {}), ...(skipReason ? { skipReason } : {}) }
    const grading = { graders: graders ?? [], item }
    return prepare(mode, member, own, run, source, '', family, picks, named, grading, oracles)
  })
  if (pick) applyWhere(where, shownKeys, prepared)
  for (const p of prepared) p.commit()
}

/**
 * The checks `where` needs across an eval's cases, then the pairs it left out: each case's own on
 * its plan, and every case's in the eval's notes. A cell that no case runs on is refused, and so
 * is an eval it leaves nothing to run.
 */
function applyWhere(where: string, keys: string[], prepared: Prepared[]): void {
  const picks = prepared.flatMap((p) => (p.planned.picked ? [p.planned.picked] : []))
  if (!picks.length) return
  const excluded = picks.flatMap((p) => p.excluded)
  const kept = new Set(picks.flatMap((p) => p.keptCells))
  if (!kept.size) {
    throw new UsageError(
      `${where}'s where excludes all ${excluded.length} case-and-environment pairs, so it has nothing to run.`,
    )
  }
  const empty = picks.flatMap((p) => p.cells).find((c) => !kept.has(c.key))
  if (empty) {
    throw new UsageError(
      `${where}'s where leaves cell ${empty.key} with no cases. Leave ${empty.environment} out of environments, or widen where.`,
    )
  }
  if (!excluded.length) return
  const byEnv = new Map<string, string[]>()
  for (const e of excluded) {
    const on = e.harness ? `${e.environment} for ${e.harness}` : e.environment
    const list = byEnv.get(on) ?? []
    if (!list.includes(e.case)) list.push(e.case)
    byEnv.set(on, list)
  }
  const order = (k: string) => keys.indexOf(k)
  const notes = [
    `where excludes ${excluded.length} ${excluded.length === 1 ? 'pair' : 'pairs'}`,
    ...[...byEnv].map(
      ([on, list]) => `excluded on ${on}: ${list.sort((a, b) => order(a) - order(b)).join(', ')}`,
    ),
  ]
  const plans = new Set<EvalPlan>()
  for (const p of prepared) {
    const own = p.planned.picked?.excluded ?? []
    for (const t of p.planned.tests ?? []) {
      plans.add(t.trial.plan)
      if (own.length) t.trial.plan.excluded = own
      if (t.trial.family) t.trial.plan.familyExcluded = excluded
    }
  }
  // A completed trial's plan is a copy that shares its notes.
  for (const list of new Set([...plans].map((p) => p.notes))) list.push(...notes)
}

const EVAL = Symbol.for('reeval.eval')
const DEFINED = Symbol.for('reeval.defined')

/** Every `defineEval` result in this process, whichever copy of reeval made it. */
const definedEvals = (): object[] => {
  const g = globalThis as { [DEFINED]?: object[] }
  g[DEFINED] ??= []
  return g[DEFINED]
}

/** Spec keys that aren't eval options. */
type SpecOnly = {
  task?: unknown
  skip?: unknown
  environment?: unknown
  environments?: unknown
  graders?: unknown
  oracles?: unknown
}

/**
 * One eval: an eval file's default export. Its id is the file's path from the evals root without
 * `.eval.ts`. With `cases`, the task takes the trial and its case, typed from the list.
 */
export function defineEval<const T, N extends number = number>(
  spec: CaseEvalSpec<T, N>,
): CaseEvalSpec<T, N>
export function defineEval<N extends number = number>(spec: EvalSpec<N>): EvalSpec<N>
export function defineEval(spec: object): object {
  if (!isObjectLike(spec) || Array.isArray(spec)) {
    throw new UsageError(
      `defineEval takes one object, e.g. defineEval({ agents, environment, task: async (c) => { … } }) (got ${spec === null ? 'null' : typeof spec}).`,
    )
  }
  Object.defineProperty(spec, EVAL, { value: true })
  definedEvals().push(spec)
  return spec
}

/**
 * Registers a loaded TypeScript eval file's eval, its default export. A file with none, one that
 * isn't a `defineEval` result, or more than one `defineEval` call is refused: an eval file is one
 * eval, and one that declares none would drop out of every run unseen.
 */
export function declareDefault(file: string, module: unknown): void {
  // jiti's interop answers `default` with the module itself when it has none.
  const value =
    isObjectLike(module) && Object.keys(module).includes('default')
      ? (module as { default?: unknown }).default
      : undefined
  const expected = "An eval file's default export is its eval: export default defineEval({ … })."
  if (value === undefined) throw new UsageError(`it has no default export. ${expected}`)
  if (!isObjectLike(value) || !(EVAL in value)) {
    throw new UsageError(`its default export isn't a defineEval result. ${expected}`)
  }
  const count = definedEvals().length
  if (count > 1) {
    throw new UsageError(
      `it calls defineEval ${count} times. An eval file is one eval, its default export: give each other eval a file of its own.`,
    )
  }
  const { config } = getRunContext()
  const rel = relativeFile(config.root, file)
  const id = fileEvalId(config.include, rel)
  const bad = badEvalId(id)
  if (bad) throw new UsageError(bad)
  const { task, skip, environment, environments, graders, oracles, ...rest } = value as SpecOnly &
    EvalOptions
  const defs = graders === undefined ? undefined : graderList(graders, rel)
  const oracleDefs = oracles === undefined ? undefined : oracleList(oracles, rel)
  if (typeof task !== 'function') {
    throw new UsageError(
      `its eval has no task. Give defineEval the eval's body, e.g. task: async (c) => { … }.`,
    )
  }
  if (skip !== undefined && typeof skip !== 'boolean' && !(typeof skip === 'string' && skip)) {
    throw new UsageError(
      `skip in ${rel} must be true, false or why it's skipped, e.g. skip: 'flaky on CI' (got ${JSON.stringify(skip)}).`,
    )
  }
  if (environments !== undefined) {
    throw new UsageError(
      `${rel} sets environments. defineEval takes environment: one environment, or a list.`,
    )
  }
  const options = {
    ...rest,
    ...(environment !== undefined ? { environment } : {}),
  } as EvalOptions
  const mode: DeclaredMode = skip ? 'skip' : 'run'
  const skipReason = typeof skip === 'string' ? skip : undefined
  const base = dirname(file)
  if ('cases' in options) {
    const label = (key: string) => `${rel} case "${key}"`
    const fn = task as CaseFn<unknown>
    const written = options as EvalOptions & CaseOptions<unknown>
    registerCases(mode, id, written, fn, rel, label, skipReason, base, false, defs, oracleDefs)
    return
  }
  if ('where' in options) {
    throw new UsageError(
      `${rel} sets where without cases. where picks case-and-environment pairs; to drop an environment, leave it out of environment.`,
    )
  }
  const fn = task as EvalFn
  const source = { body: bodyHash(fn, rel, file) }
  const named = { label: rel, ...(skipReason ? { skipReason } : {}) }
  const grading = defs && { graders: defs, item: { key: '' } }
  register(
    mode,
    id,
    withPaths(options, rel, base),
    fn,
    source,
    '',
    undefined,
    named,
    grading,
    oracleDefs,
  )
}

/**
 * Declares a tree's groups and evals as the calls that made it would, in the file being
 * collected; `bodyFor` gives each eval's body by its id. A tree from another language is
 * checked against the contract first. Its relative host paths resolve against the directory of
 * the file being collected, as a TypeScript eval file's do against its own.
 */
export function declareTree(nodes: readonly DeclaredNode[], bodyFor: (id: string) => EvalFn): void {
  const problem = declarationProblem(nodes)
  if (problem) throw new UsageError(problem)
  const file = collectingFile()
  declareNodes(nodes, bodyFor, file ? dirname(file) : process.cwd())
}

function declareNodes(
  nodes: readonly DeclaredNode[],
  bodyFor: (id: string) => EvalFn,
  base: string,
): void {
  for (const node of nodes) {
    if (node.type === 'todo') registerTodo(node.name)
    else if (node.type === 'group') {
      const children = node.children
      const where = `group("${redactSecrets(node.name)}")`
      defineGroup(node.mode)(node.name, optionsFrom(node.options, where, base), () =>
        declareNodes(children, bodyFor, base),
      )
    } else if (node.family || node.graders) {
      const where = `evaluate("${redactSecrets(node.name)}")`
      const options = optionsFrom(node.options, where, base)
      checkOnly(node.mode, 'evaluate')
      const graders =
        node.graders &&
        graderList(
          node.graders.map((d) => builtinFromData(d, `graders in ${where}`)),
          where,
        )
      const item = node.source.caseJson ? (JSON.parse(node.source.caseJson) as Case) : { key: '' }
      const grading = graders && { graders, item }
      register(
        node.mode,
        node.name,
        options,
        bodyFor(node.body),
        node.source,
        '',
        node.family,
        {},
        grading,
      )
    } else
      defineEvaluate(node.mode, node.source)(
        node.name,
        optionsFrom(node.options, `evaluate("${redactSecrets(node.name)}")`, base),
        bodyFor(node.body),
      )
  }
}

/**
 * Options from their data forms, with host paths absolute against `base`: environments become
 * `Environment`s again.
 */
function optionsFrom(written: EvalOptionsData, where: string, base: string): EvalOptions {
  refuseIllegalCompare(written, where)
  const resolved = withPaths(written as GroupOptions, where, base) as EvalOptionsData
  const { environment, compare, ...rest } = resolved
  const missing = missingIn(where)
  const asEnv = (env: EnvironmentData, field: string) =>
    environmentFrom(environmentPaths(env, base, field, missing) as EnvironmentData)
  const asEnvs = (value: EnvironmentListData, field: string): EnvironmentListData<Environment> => {
    if (Array.isArray(value)) return value.map((e, i) => asEnv(e, `${field}[${i}]`))
    if ('only' in value) return value
    if ('add' in value) {
      return { add: [value.add].flat().map((e, i) => asEnv(e, `${field}.add[${i}]`)) }
    }
    return asEnv(value, field)
  }
  const own = environment !== undefined ? { environment: asEnvs(environment, 'environment') } : {}
  if (compare === undefined) return { ...rest, ...own } as EvalOptions
  const variants = compare.variants.map((v, i) => asEnv(v, `compare.variants[${i}]`))
  return {
    ...rest,
    compare: { ...compare, baseline: asEnv(compare.baseline, 'compare.baseline'), variants },
  } as EvalOptions
}

/**
 * Declaration-tree API for conformance goldens and other-language runners (Python); not the
 * one-eval-per-file `defineEval` authoring path.
 */
export const group: GroupFn & { skip: GroupFn; only: GroupFn; todo: (name: string) => void } =
  Object.assign(defineGroup('run'), {
    skip: defineGroup('skip'),
    only: defineGroup('only'),
    todo: (name: string) => registerTodo(name),
  })

export const evaluate: EvaluateFn & {
  skip: EvaluateFn
  only: EvaluateFn
  todo: (name: string) => void
} = Object.assign(defineEvaluate('run', undefined, true), {
  skip: defineEvaluate('skip', undefined, true),
  only: defineEvaluate('only', undefined, true),
  todo: registerTodo,
})
