// An eval's plan from its declaration alone: the options cascade, the profile and tags, the
// matrix, the egress, MCP and plugin refusals, and each trial's gate. Pure but for reading local
// plugins: whoever declared the eval (an eval file's `evaluate`, or a declaration tree) registers
// what it returns.

import type { DeclaredFamily, DeclaredSource } from './declaration.ts'
import { MAX_TIMER_MS, parseDuration } from './duration.ts'
import { allowedHosts, unenforceable } from './egress.ts'
import type { Gate, TestMode } from './engine/runtime.ts'
import {
  buildRefusal,
  builtPlugins,
  duplicateLocalPlugin,
  fetchesAtStart,
  layeredPlugins,
  localPlugin,
  localSkills,
  type PluginContents,
  PluginProblem,
  pluginCall,
  pluginSourceLabel,
} from './environment/plugins.ts'
import { filesOf, serviceReferences, workspaceOf } from './environment.ts'
import { UsageError } from './errors.ts'
import { caseHash, optionsHash } from './eval-source.ts'
import { fellBackToDirect, resolveModelGateway } from './gateway/models.ts'
import { openRouterFallbacks } from './gateway/openrouter-models.ts'
import { resolveGateway } from './gateway/resolve.ts'
import { vercelBaseUrl, vercelBaseUrlProblem, vercelCredentialProblem } from './gateway/vercel.ts'
import { type VertexSettings, vertexSettings } from './gateway/vertex.ts'
import { refusedMcp, refusedPlugins, refusedSharedMachine } from './harness/agents.ts'
import { withDefaultEffort } from './harness/default-effort.ts'
import { evalId, relativeFile, trialId, trialKey } from './ids.ts'
import {
  brokeredIn,
  type Cascading,
  cascade,
  checkOptions,
  evalPlan,
  expand,
  harnessId,
  type Level,
  matchesTags,
  type PlannedTrial,
  plainEnv,
  plainEnvError,
  plainHeaderError,
  plainHeaders,
  type ResolvedEval,
  sandboxProvider,
  sandboxSetBy,
  secretVarsIn,
  trialsOf,
  unbrokered,
  unbrokeredError,
} from './options.ts'
import type { OracleCellMeta } from './oracle/types.ts'
import { providerLimit, sandboxKind } from './sandbox/kinds.ts'
import { place, type Target } from './sandbox/place.ts'
import type { Limits } from './scheduler/core.ts'
import { startEnv } from './startup.ts'
import { suiteMatchesEvalName, suiteMatchesFile } from './suite.ts'
import { baselineTraitKeys, filtersLabel, pickTraits, traitFilters } from './traits.ts'
import { setupAllowance, type TrialSpec } from './trial/index.ts'
import type {
  EnvVars,
  EvalOptions,
  EvalSource,
  GroupOptions,
  ProviderDescriptor,
  ResolvedConfig,
  ResolvedGateway,
  RunContext,
  TraitFilter,
  TrialMeta,
} from './types.ts'
import { type CaseWhere, type PickedPairs, pickPairs } from './where.ts'

/** Lets the trial's own eval timer fire before the engine's backstop, so the message and cleanup are its own. */
const GRACE_MS = 5_000

/** The sandbox kinds a service can run beside: they have a container engine on the same host. */
const SERVICE_SANDBOXES: readonly string[] = ['docker', 'fake']

/** One eval as declared: its name, mode, enclosing groups (outermost first) and own options. */
export type EvalDeclaration = {
  name: string
  mode: TestMode
  groups: { name: string; options: GroupOptions }[]
  options: EvalOptions
  /** Its body's hash and case data, from whoever declared it. */
  source: DeclaredSource
  /** Set on each case of an eval with `cases`. */
  family?: DeclaredFamily
  /** Set on each case of an eval with `cases` and `where`. */
  where?: CaseWhere
  /** What messages call the eval; `evaluate("…")` with its groups when unset. */
  label?: string
  /** Why the eval is skipped, as its `skip` says; with mode `skip`. */
  skipReason?: string
  /** Oracles declared on the eval (`defineOracle`), used only when `ctx.oracle` is set. */
  oracles?: ReadonlyArray<OracleCellMeta & { timeoutMs?: number }>
}

/** Where the eval is planned: the run, the eval file, and how many evals the file planned before it. */
export type PlanContext = Pick<
  RunContext,
  | 'config'
  | 'suite'
  | 'trials'
  | 'tags'
  | 'traits'
  | 'concurrency'
  | 'completed'
  | 'cursorEfforts'
  | 'oracle'
> & {
  /** The eval file's path, absolute. */
  file: string | undefined
  /** Its place among the file's planned evals, for the scheduler's tie-break. */
  order: number
  /** Where the trials' sandboxes run; this machine when unset. */
  target?: Target
}

/** One test to register: a trial, or the one entry that stands for a skipped eval. */
export type PlannedTest = {
  name: string
  mode: TestMode
  trial: TrialMeta
  /** The engine's backstop timeout; none for a skipped eval. */
  timeout?: number
  /** What the trial needs before it starts; none for a skipped eval. */
  gate?: Gate
  /** How the trial runs; none for a skipped eval. */
  spec?: TrialSpec
}

function configLevel(config: ResolvedConfig): Cascading {
  const { trials, bestOf } =
    config.trials !== undefined ? trialsOf(config.trials) : { trials: undefined }
  return {
    agents: config.agents,
    sandbox: config.sandbox,
    environment: config.environment,
    compare: undefined,
    trials,
    bestOf,
    minScore: config.minScore,
    services: [],
    gate: config.gate,
    env: config.env,
    egress: config.egress !== undefined ? { inherited: config.egress } : {},
    judge: config.judge,
    capture: config.capture,
    questions: [],
    timeout: undefined,
    snapshot: config.snapshot,
    tags: [],
    revision: undefined,
    pin: [],
    sources: {},
  }
}

/** An eval's plan: its tests, and the agent ids it runs on before a suite's filter. */
export type PlannedEval = {
  /** `null` when the run's tags or suite selection leave the eval out (it isn't counted in `order`). */
  tests: PlannedTest[] | null
  harnesses: string[]
  /** The trait keys its baseline environments define, for the run-wide `--trait` check. */
  traits: string[]
  /** What `where` kept and left out of this case; unset without `where`. */
  picked?: Omit<PickedPairs, 'kept'>
}

/** The tests an eval registers. Throws a UsageError for options the plan refuses. */
export function planEval(declaration: EvalDeclaration, ctx: PlanContext): PlannedEval {
  const { name, groups: enclosing, options: own } = declaration
  const fullName = [...enclosing.map((g) => g.name), name].join(' › ')
  const where = declaration.label ?? `evaluate("${fullName}")`
  checkOptions(own, where)
  const levels: Level[] = [
    ...enclosing.map((g) => ({ options: g.options, where: `group("${g.name}")` })),
    { options: own, where },
  ]
  const cascaded = cascade(configLevel(ctx.config), levels, where, {
    suite: ctx.suite,
    trials: ctx.trials,
    skipped: declaration.mode === 'skip' || declaration.mode === 'todo',
    pooled: (declaration.family?.cases ?? 0) >= 2,
  })
  const resolvedBase =
    declaration.skipReason && !cascaded.skip
      ? { ...cascaded, skip: declaration.skipReason }
      : cascaded
  const { agents: harnesses } = resolvedBase
  if (
    ctx.suite?.files?.length &&
    ctx.file &&
    !suiteMatchesFile(relativeFile(ctx.config.root, ctx.file), ctx.suite.files)
  ) {
    return { tests: null, harnesses, traits: [] }
  }
  if (
    ctx.suite?.evals?.length &&
    !suiteMatchesEvalName(name, ctx.suite.evals) &&
    !suiteMatchesEvalName(fullName, ctx.suite.evals) &&
    !(declaration.family && suiteMatchesEvalName(declaration.family.name, ctx.suite.evals))
  ) {
    return { tests: null, harnesses, traits: [] }
  }
  if (!matchesTags(resolvedBase.resolved.tags, ctx.tags)) {
    return { tests: null, harnesses, traits: [] }
  }
  let resolvedEval = resolvedBase
  let oracleByHarness: Map<string, OracleCellMeta & { timeoutMs?: number }> | undefined
  if (ctx.oracle && !resolvedEval.skip) {
    const allOracles = declaration.oracles ?? []
    const selected =
      ctx.oracle === true
        ? allOracles
        : allOracles.filter((o) => Array.isArray(ctx.oracle) && ctx.oracle.includes(o.name))
    if (allOracles.length === 0) {
      resolvedEval = { ...resolvedEval, skip: 'no oracle' }
    } else if (selected.length === 0) {
      const wanted = Array.isArray(ctx.oracle) ? ctx.oracle.join(', ') : ''
      resolvedEval = { ...resolvedEval, skip: `no oracle "${wanted}"` }
    } else {
      oracleByHarness = new Map(selected.map((o) => [`oracle:${o.name}`, o]))
      const base = resolvedEval.resolved
      const envs = base.compare
        ? [base.compare.baseline, ...base.compare.variants]
        : base.environment
      resolvedEval = {
        ...resolvedEval,
        resolved: {
          ...base,
          agents: selected.map((o) => ({ harness: 'fake' as const, id: `oracle:${o.name}` })),
          trials:
            ctx.trials ??
            (typeof ctx.suite?.trials === 'number' ? ctx.suite.trials : undefined) ??
            1,
          bestOf: undefined,
          gated: true,
          gates: [{ kind: 'all-pass', source: 'eval' }],
          compare: undefined,
          environment: envs,
          questions: [],
        },
      }
    }
  }
  const { resolved } = resolvedEval
  const declared = expand({
    ...resolved,
    agents: resolved.agents.map((h) => withDefaultEffort(h, ctx.cursorEfforts)),
  })
  const traits = baselineTraitKeys(declared)
  const filters = traitFilters(ctx.traits)
  const traitSkip =
    filters.length > 0 && !resolvedEval.skip && !pickTraits(declared, filters).kept.length
  const narrowed = traitSkip
    ? { ...resolvedEval, skip: noCellLeft(declared, filters) }
    : resolvedEval
  const picks: PickedPairs[] = []
  // `where`'s refusals and the pairs it leaves out don't depend on the trait filters.
  if (traitSkip && declaration.where) picks.push(pickPairs(declaration.where, declared))
  let traitExcluded: string[] = []
  const pick = (trials: PlannedTrial[]) => {
    let kept = trials
    if (declaration.where) {
      const picked = pickPairs(declaration.where, trials)
      picks.push(picked)
      kept = picked.kept
    }
    if (!filters.length) return kept
    const byTraits = pickTraits(kept, filters)
    traitExcluded = byTraits.excluded
    return byTraits.kept
  }
  const leftOut = () =>
    `${filtersLabel(filters)} ${filters.length === 1 ? 'leaves' : 'leave'} out ${traitExcluded.join(', ')}`
  let tests = planTests(declaration, ctx, where, narrowed, pick, oracleByHarness)
  const allLeftOut = !tests.length && traitExcluded.length > 0
  // `where` kept this case only where the filters leave it out.
  if (allLeftOut) {
    const skip = `no cell left: ${leftOut()}`
    tests = planTests(declaration, ctx, where, { ...narrowed, skip }, pick, oracleByHarness)
  }
  if (traitExcluded.length) {
    // A completed trial's plan is a copy that shares its notes.
    for (const t of tests) t.trial.plan.traitExcluded = traitExcluded
    const notes = new Set(tests.map((t) => t.trial.plan.notes))
    if (!allLeftOut) for (const list of notes) list.push(leftOut())
  }
  const [picked] = picks
  if (!picked) return { tests, harnesses, traits }
  const { excluded, cells, keptCells } = picked
  return { tests, harnesses, traits, picked: { excluded, cells, keptCells } }
}

/** Why an eval none of whose baseline environments the trait filters match doesn't run. */
function noCellLeft(trials: readonly PlannedTrial[], filters: readonly TraitFilter[]): string {
  const envs = [
    ...new Set(trials.filter((a) => a.cell.role === 'baseline').map((a) => a.cell.environment)),
  ]
  return `no cell left: ${filtersLabel(filters)} ${filters.length === 1 ? 'matches' : 'match'} none of ${envs.join(', ')}`
}

function planTests(
  declaration: EvalDeclaration,
  ctx: PlanContext,
  where: string,
  resolvedEval: ResolvedEval,
  pick: (trials: PlannedTrial[]) => PlannedTrial[],
  oracleByHarness?: Map<string, OracleCellMeta & { timeoutMs?: number }>,
): PlannedTest[] {
  const { name, mode, groups: enclosing } = declaration
  const groups = enclosing.map((g) => g.name)
  const { resolved } = resolvedEval
  const timeoutMs =
    resolved.timeout === undefined ? ctx.config.timeoutMs : parseDuration(resolved.timeout)
  const gateways = ctx.config.gateway
  const gatewaySet = ctx.config.gatewaySet
  const routes = new Map<string, ResolvedGateway>()
  const gatewayNotes: string[] = []
  let vertex: VertexSettings | undefined
  // Each agent carries the gateway it resolved to and the effort it runs at, so the worker,
  // egress and brokering read them from the descriptor; direct leaves the gateway unset.
  const routed = resolvedEval.skip
    ? resolved.agents
    : resolved.agents
        .map((agent) => {
          const route = resolveGateway(gateways, agent, where)
          const hid = harnessId(agent)
          if (gatewaySet || agent.gateway !== undefined) {
            routes.set(hid, route)
            const at =
              route.name === 'vercel' && !vercelBaseUrlProblem(startEnv())
                ? vercelBaseUrl(startEnv())
                : undefined
            gatewayNotes.push(
              `gateway: ${hid} → ${route.name}${at ? ` at ${at}` : ''}${route.name === 'direct' && route.skipped.length ? ' (fallback)' : ''}`,
            )
          }
          if (route.name === 'direct') return agent
          if (agent.harness !== 'fake') {
            try {
              if (route.name === 'vercel') {
                const problem = vercelCredentialProblem() ?? vercelBaseUrlProblem(startEnv())
                if (problem) throw new UsageError(problem)
              }
              if (route.name === 'vertex') {
                const entry = gateways.find((g) => g.kind === 'vertex')
                vertex ??= vertexSettings(entry?.kind === 'vertex' ? entry : {})
              }
            } catch (error) {
              if (error instanceof UsageError) {
                throw new UsageError(`${where} on ${hid}: ${error.message}`)
              }
              throw error
            }
          }
          return { ...agent, gateway: route.name }
        })
        .map((agent) => withDefaultEffort(agent, ctx.cursorEfforts))
  const plannedTrials = resolvedEval.skip
    ? []
    : pick(
        expand({ ...resolved, agents: routed }, vertex, (s) =>
          place(s, ctx.config.provider, ctx.target ?? 'here', where),
        ),
      )
  const { caseJson, ...declared } = declaration.source
  const source: EvalSource = {
    ...declared,
    ...(caseJson === undefined
      ? {}
      : {
          case: caseHash(
            caseJson,
            process.env,
            secretValues(resolved.env, resolvedEval.skip ? expand(resolved) : plannedTrials),
          ),
        }),
    options: optionsHash([...enclosing.map((g) => g.options), declaration.options]),
  }
  let judge: TrialMeta['judge']
  if (plannedTrials.length) {
    try {
      const gateway = resolveModelGateway(
        resolved.judge.model,
        resolved.judge.gateway,
        { gateways },
        'the judge model',
      )
      const { model } = resolved.judge
      if (typeof model === 'string') judge = { model, ...(gateway ? { gateway } : {}) }
      if (gatewaySet && fellBackToDirect(gateway, resolved.judge.gateway, { gateways })) {
        gatewayNotes.push(`gateway: judge ${model} → direct (fallback)`)
      }
    } catch (error) {
      if (error instanceof UsageError) throw new UsageError(`${where}: ${error.message}`)
      throw error
    }
    const decideModel = ctx.config.decide.model
    if (typeof decideModel === 'string') {
      try {
        resolveModelGateway(decideModel, undefined, { gateways }, 'decide.model')
      } catch (error) {
        if (error instanceof UsageError) throw new UsageError(`${where}: ${error.message}`)
        throw error
      }
    }
  }
  if (ctx.config.secrets.unbrokered === 'error') {
    const [first] = unbrokered(resolved.env, plannedTrials)
    if (first) throw new UsageError(unbrokeredError(first, where, ctx.config.file))
    const [plain] = plainHeaders(plannedTrials)
    if (plain) throw new UsageError(plainHeaderError(plain, where, ctx.config.file))
    const [plainVar] = plainEnv(resolved.env, plannedTrials)
    if (plainVar) throw new UsageError(plainEnvError(plainVar, where, ctx.config.file))
  }
  const pluginNotes: string[] = []
  const pluginLabels = new Map<PlannedTrial, string[]>()
  for (const planned of plannedTrials) {
    const why = unenforceable(planned.egress, planned.sandbox, where)
    if (why) throw new UsageError(why)
    const [service] = resolved.services
    if (service && !SERVICE_SANDBOXES.includes(planned.sandbox.kind)) {
      throw new UsageError(
        `${where} declares the service ${service.name}, which runs beside a docker() or fakeSandbox() sandbox only, not ${planned.sandbox.kind}. Run the eval in one of those.`,
      )
    }
    const declared = new Set(resolved.services.map((s) => s.name))
    for (const [label, name] of serviceReferences(resolved.env, planned.environment.layers)) {
      if (!declared.has(name)) {
        throw new UsageError(
          `${where}: ${label} reads the service ${name}, which the eval doesn't declare. Add it to the eval's services.`,
        )
      }
    }
    const on = `${where} on ${harnessId(planned.agent)}`
    const mcp = refusedMcp(planned.agent, planned.environment.layers)
    if (mcp) throw new UsageError(`${on}: ${mcp}`)
    const kind = sandboxKind(planned.sandbox)
    const slots = kind.slotNetworks?.(planned.sandbox)
      ? 1
      : (kind.slotsPerMachine?.(planned.sandbox) ?? 1)
    const shared = refusedSharedMachine(planned.agent, slots)
    if (shared) throw new UsageError(`${on}: ${shared}`)
    const plugins = planPlugins(planned, ctx.config.root)
    if (plugins.refusal) throw new UsageError(`${on}: ${plugins.refusal}`)
    for (const note of plugins.notes) if (!pluginNotes.includes(note)) pluginNotes.push(note)
    if (plugins.labels.length) pluginLabels.set(planned, plugins.labels)
  }
  const path = ctx.file ? relativeFile(ctx.config.root, ctx.file) : null
  const rankFile = relativeFile(ctx.config.root, ctx.file ?? '')
  const family = declaration.family && {
    id: evalId(rankFile, [...groups, declaration.family.name]),
    ...declaration.family,
  }
  const agentBy = resolved.sources?.agents ?? ctx.config.file
  const plan = evalPlan(resolvedEval, plannedTrials, { configFile: ctx.config.file, file: path })
  // OpenRouter's fallbacks reach only reeval's own calls; the plan says so where they're on.
  if (gatewayNotes.length && openRouterFallbacks(gateways)) {
    gatewayNotes.push(
      "gateway: openrouter() fallbacks on: reeval's own calls may fail over to another upstream provider; the agents' calls take OpenRouter's own routing",
    )
  }
  const provider = ctx.config.provider
  const placedNotes = provider
    ? [
        ...new Set(
          plannedTrials.flatMap((a) =>
            a.sandbox.kind === provider.kind
              ? [`sandbox: ${a.cell.sandbox} on ${providerLabel(provider)}`]
              : a.sandbox.kind === 'fake'
                ? [
                    `sandbox: ${a.cell.sandbox} runs on this machine; ${provider.kind}() takes docker() sandboxes`,
                  ]
                : [],
          ),
        ),
      ]
    : []
  plan.notes.push(...gatewayNotes, ...pluginNotes, ...placedNotes)
  const setByOf = (planned: PlannedTrial) => ({
    sandbox: sandboxSetBy(planned, resolved, ctx.config.file),
    agent: agentBy,
  })
  if (resolvedEval.skip) {
    const [first] = expand(resolved)
    if (!first) return []
    const trial: TrialMeta = {
      name,
      groups,
      tags: resolved.tags,
      ...(resolved.revision !== undefined ? { revision: resolved.revision } : {}),
      source,
      cell: first.cell,
      n: 1,
      label: '',
      agent: first.agent,
      sandbox: first.sandbox,
      setBy: setByOf(first),
      minScore: first.minScore,
      gated: false,
      gates: [],
      brokered: [],
      secretVars: [],
      egress: first.egress,
      plan,
      ...(family ? { family } : {}),
    }
    return [{ name: `${name} [${trialId(first.cell.key, 1)}]`, mode: 'skip', trial }]
  }
  const cells: string[] = []
  return plannedTrials.map((planned) => {
    if (!cells.includes(planned.cell.key)) cells.push(planned.cell.key)
    const workspace = workspaceOf(planned.environment.layers)
    const files = filesOf(planned.environment.layers)
    const builds = builtPlugins(planned.environment.layers)
    const setBy = builds.length
      ? {
          ...setByOf(planned),
          pluginBuilds: `environment ${planned.environment.name}${path ? ` in ${path}` : ''}`,
        }
      : setByOf(planned)
    const id = evalId(rankFile, [...groups, name])
    const key = trialKey(id, planned.cell.key, planned.n)
    const done = ctx.completed?.includes(key)
    const skip = done ? 'already completed in this run' : undefined
    const foundOracle = oracleByHarness?.get(planned.cell.harness)
    const oracle: OracleCellMeta | undefined = foundOracle
      ? { name: foundOracle.name, digest: foundOracle.digest, expect: foundOracle.expect }
      : undefined
    const trialTimeoutMs =
      foundOracle?.timeoutMs !== undefined ? Math.max(timeoutMs, foundOracle.timeoutMs) : timeoutMs
    const trial: TrialMeta = {
      name,
      groups,
      tags: resolved.tags,
      ...(resolved.revision !== undefined ? { revision: resolved.revision } : {}),
      source,
      cell: planned.cell,
      n: planned.n,
      label: planned.label,
      agent: planned.agent,
      sandbox: planned.sandbox,
      setBy,
      minScore: planned.minScore,
      gated: planned.gated,
      gates: planned.gates,
      ...(planned.bestOf !== undefined ? { bestOf: planned.bestOf } : {}),
      brokered: brokeredIn(resolved.env, planned),
      secretVars: secretVarsIn(resolved.env, planned),
      egress: planned.egress,
      ...(workspace ? { workspace } : {}),
      ...(files.length ? { files } : {}),
      ...(pluginLabels.has(planned) ? { plugins: pluginLabels.get(planned) } : {}),
      ...(builds.length ? { pluginBuilds: builds } : {}),
      ...(resolved.services.length ? { services: resolved.services.map((s) => s.name) } : {}),
      plan: skip ? { ...plan, skip } : plan,
      ...(skip ? { skip } : {}),
      ...(family ? { family } : {}),
      ...(routes.has(harnessId(planned.agent))
        ? { gateway: routes.get(harnessId(planned.agent)) }
        : {}),
      ...(judge ? { judge } : {}),
      ...(oracle ? { oracle } : {}),
    }
    return {
      name: `${name} [${trialId(planned.cell.key, planned.n)}]`,
      mode: skip ? 'skip' : mode,
      trial,
      timeout: skip
        ? undefined
        : // A longer backstop would fire at once.
          Math.min(trialTimeoutMs + setupAllowance(planned) + GRACE_MS, MAX_TIMER_MS),
      gate: skip
        ? undefined
        : {
            limits: trialLimits(planned, ctx.concurrency),
            rank: {
              eval: id,
              file: rankFile,
              order: ctx.order,
              n: planned.n,
              cell: cells.indexOf(planned.cell.key),
            },
          },
      spec: skip
        ? undefined
        : {
            ...planned,
            name,
            groups,
            timeoutMs: trialTimeoutMs,
            env: resolved.env,
            services: resolved.services,
            judge: resolved.judge,
            capture: resolved.capture,
            snapshot: resolved.snapshot,
            sources: { ...resolved.sources, sandbox: setBy.sandbox },
            notes: resolvedEval.notes,
            ...(oracle ? { oracle } : {}),
          },
    }
  })
}

/**
 * The values of the `secret()` variables the trials read. The record masks them once the run
 * has planned, and the case hash is taken here, before that, so it masks them itself.
 */
function secretValues(env: EnvVars, trials: readonly PlannedTrial[]): string[] {
  const names = new Set(trials.flatMap((a) => secretVarsIn(env, a)))
  return [...names].flatMap((name) => process.env[name] ?? [])
}

/**
 * What the plan can tell of a trial's plugins before any is fetched: a build outside Docker, a
 * local plugin's content, and the harness's refusal, as a refusal; the commands that fetch a
 * package at start, as notes under `proxy` and `allow-all`; and a label for each plugin. Git and npm plugins
 * are read when the trial resolves its environment, which refuses them the same way.
 */
function planPlugins(
  planned: PlannedTrial,
  root: string,
): { refusal?: string; notes: string[]; labels: string[] } {
  const { layers } = planned.environment
  const sources = layeredPlugins(layers)
  if (sources.length === 0) return { notes: [], labels: [] }
  const read: PluginContents[] = []
  const unread: string[] = []
  const labels: string[] = []
  for (const source of sources) {
    const call = pluginCall(source, root)
    const p = localPlugin(source, root)
    if (p instanceof PluginProblem) return { refusal: p.message, notes: [], labels }
    const build = buildRefusal(source, planned.sandbox, p?.name, root)
    if (build) return { refusal: build, notes: [], labels }
    if (p) read.push(p)
    else unread.push(call)
    labels.push(p ? `${p.name} (${p.kept.join(', ')})` : pluginSourceLabel(source, root))
  }
  const twice = duplicateLocalPlugin(layers, root)
  if (twice) return { refusal: twice, notes: [], labels }
  const own = {
    skills: localSkills(layers, root),
    mcp: [...new Set(layers.flatMap((l) => Object.keys(l.spec.mcp ?? {})))],
  }
  const refusal = refusedPlugins(planned.agent, read, own, unread)
  if (refusal) return { refusal, notes: [], labels }
  return { ...fetchesAtStart(read, allowedHosts(planned.egress)), labels }
}

/** The run-wide cap, plus the sandbox provider's and agent's own caps when they set one. */
function trialLimits(planned: PlannedTrial, concurrency: number): Limits {
  const limits: Limits = { trials: concurrency }
  const { sandbox, agent } = planned
  const cap = providerLimit(sandbox)
  if (cap) limits[`sandbox:${sandboxProvider(sandbox)}`] = cap
  if (agent.maxConcurrent) limits[`harness:${agent.harness}`] = agent.maxConcurrent
  return limits
}

/** What names a provider's account rather than its machines, which its label leaves out. */
const ACCOUNT = new Set(['kind', 'apiKey', 'prefix'])

/** `provider` as its helper call, with the machine options it sets. */
function providerLabel(provider: ProviderDescriptor): string {
  const set = Object.entries(provider)
    .filter(([key, value]) => !ACCOUNT.has(key) && value !== undefined)
    .map(([key, value]) => `${key}: ${typeof value === 'string' ? `'${value}'` : String(value)}`)
  return `${provider.kind}(${set.length ? `{ ${set.join(', ')} }` : ''})`
}
