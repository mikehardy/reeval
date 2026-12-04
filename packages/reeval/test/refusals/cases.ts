// Every refusal of the SDK-facing contract, by segment: an input and the call that checks it.
// test/refusals.test.ts runs each and holds its exact message (or `null`, accepted) to
// test/refusals/<segment>.json, so a change of wording, or of what's accepted, shows as a diff.
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  antigravity,
  claudeCode,
  codex,
  cursor,
  fakeAgent,
  fx,
  goose,
  grokBuild,
  opencode,
  pi,
  withOptions,
} from '../../src/agent.ts'
import { checkResumeState } from '../../src/bundle/index.ts'
import {
  checkGateways,
  malformedCredentials,
  missingCredentials,
  parseYamlConfig,
  resolveConfig,
  resolveConfigData,
} from '../../src/config.ts'
import { declarationProblem } from '../../src/contract/declaration.ts'
import {
  execOptionsProblem,
  trialAbortProblem,
  trialDoneProblem,
  trialRequestProblem,
  trialStartProblem,
} from '../../src/contract/trial.ts'
import type { DeclaredNode } from '../../src/declaration.ts'
import { useEngine } from '../../src/engine/runtime.ts'
import { buildRefusal, readMarketplace } from '../../src/environment/plugins.ts'
import { defineEnvironment } from '../../src/environment.ts'
import { UsageError } from '../../src/errors.ts'
import { bodyHash, caseJson } from '../../src/eval-source.ts'
import { declareDefault, declareTree, defineEval } from '../../src/evaluate.ts'
import { allPass, anyPass, minLift, passRate } from '../../src/gate.ts'
import { resolveModelGateway } from '../../src/gateway/models.ts'
import { resolveGateway } from '../../src/gateway/resolve.ts'
import { vercelCredentialProblem } from '../../src/gateway/vercel.ts'
import { vertexSettings } from '../../src/gateway/vertex.ts'
import {
  calledTool,
  inDiff,
  observed,
  pageStatus,
  turns,
  usedSkill,
  withinLimits,
} from '../../src/grade/builtins.ts'
import { defineGrader } from '../../src/grade/define.ts'
import { judge } from '../../src/grade/judge-grader.ts'
import { refusedMcp } from '../../src/harness/agents.ts'
import { cloud } from '../../src/internal-vm.ts'
import { judgeRoute } from '../../src/judge/index.ts'
import { checkHarnesses, checkOptions } from '../../src/options.ts'
import { planEval } from '../../src/plan-eval.ts'
import { boat } from '../../src/provider-boat.ts'
import { daytona } from '../../src/provider-daytona.ts'
import { vercel } from '../../src/provider-vercel.ts'
import { PrepareError } from '../../src/sandbox/provider.ts'
import { dockerProblem } from '../../src/sandbox/providers.ts'
import {
  servicesDockerTooOldMessage,
  servicesNeedDockerMessage,
} from '../../src/sandbox/services-preflight.ts'
import { missingImagesMessage, pullSpaceMessage } from '../../src/sandbox/tart-images.ts'
import { docker, fakeSandbox, podman, tart } from '../../src/sandbox.ts'
import { readSecretsFile } from '../../src/secrets-file.ts'
import { defineService } from '../../src/service.ts'
import { defineSuite } from '../../src/suite.ts'
import { checkTraitKeys, traitFilters, traitFlags } from '../../src/traits.ts'
import type {
  EnvironmentHelpers,
  GateOption,
  GatewayDescriptor,
  GatewayName,
  HarnessDescriptor,
  PluginSource,
  RunContext,
  SandboxDescriptor,
} from '../../src/types.ts'

/** A case's run takes its name; `skip`, when set, is why this machine can't run it. */
export type Case = [name: string, run: (name: string) => unknown, skip?: string]

const WHERE = 'evals/a.eval.ts'
const options = (o: unknown) => () => checkOptions(o as object, WHERE)
const harnesses =
  (...list: unknown[]) =>
  () =>
    checkHarnesses(list, WHERE)
const config = (c: unknown) => () => resolveConfig(c as never, '/project', 'reeval.config.ts')
const yaml = (text: string) => () =>
  resolveConfigData(parseYamlConfig(text, 'reeval.yaml'), '/project', 'reeval.yaml')
const configIn = (c: unknown) => () => resolveConfig(c as never, DIR, 'reeval.config.ts')
const yamlIn = (text: string) => () =>
  resolveConfigData(parseYamlConfig(text, 'reeval.yaml'), DIR, 'reeval.yaml')
/** `--trait` flags against the keys the collected evals define. */
const traitKeys = (flags: string[], known: string[]) => () =>
  checkTraitKeys(traitFilters(traitFlags(flags)), known)
const env = (spec: unknown) => () => defineEnvironment('e', spec as never)
const helpers = (use: (h: EnvironmentHelpers) => unknown) => () =>
  defineEnvironment('e', (h) => ({ files: { 'a.txt': 'a' }, ...(use(h) as object) }))
/** What the plan says of a plugin's build in a sandbox. */
const build = (p: PluginSource, sandbox: SandboxDescriptor, name?: string) => () => {
  const refusal = buildRefusal(p, sandbox, name)
  if (refusal) throw new UsageError(refusal)
}
const any =
  // biome-ignore lint/suspicious/noExplicitAny: refusals are about values the types refuse
    (f: (...args: any[]) => unknown, ...args: unknown[]) =>
    () =>
      f(...args)

/** What the plan says of an environment's MCP servers on a harness. */
const mcpOn = (harness: HarnessDescriptor, use: (h: EnvironmentHelpers) => object) => () => {
  const refusal = refusedMcp(harness, defineEnvironment('e', use).layers)
  if (refusal) throw new UsageError(refusal)
}
const OPENCODE = opencode({ model: 'google/gemini-3.8-flash' })
const SEQUOIA = 'ghcr.io/cirruslabs/macos-sequoia-base:latest'
/** What ghcr.io says the Sequoia base weighs: compressed layers, and the unpacked disk. */
const SIZE = { download: 25_458_766_500, disk: 50_033_579_673 }
/**
 * A message reeval builds, refused as preflight refuses it. This pins the wording only:
 * `test/tart-images.test.ts` drives the path to each, and its exit code, end to end.
 */
const refuse = (message: string) => () => {
  throw new UsageError(message)
}
/** As {@link refuse}, for a refusal that's the machine's state, not the config: exit 3. */
const refuseInfra = (message: string) => () => {
  throw new PrepareError({
    class: 'resource',
    stage: 'tart',
    ref: null,
    cause: 'enospc',
    log: null,
    message,
  })
}
/** A fake-sandbox eval's services, as preflight checks them. */
const SERVICE_USE = {
  eval: 'evaluate("e")',
  services: ['payments'],
  sandbox: { kind: 'fake' },
} as const
const SPACE = {
  needs: 50_167_797_401,
  free: 31e9,
  prunable: 0,
  dir: '/Users/me/.tart',
  unsized: [],
  verdict: 'short',
} as const

/** A config's `gateway` list as the plan walks it: `direct()` at the end unless placed or off. */
const listed = (gateways: GatewayDescriptor[]) =>
  checkGateways(gateways, 'gateway', 'reeval.config.ts')
/** Which gateway a harness resolves to in a config's list, with reeval's own gateways. */
const route = (gateways: GatewayDescriptor[], harness: HarnessDescriptor) => () =>
  resolveGateway(listed(gateways), harness, WHERE)
/** Which gateway a model reeval calls itself (the judge's) resolves to in a config's list. */
const model = (name: string, pin: GatewayName | undefined, gateways: GatewayDescriptor[]) => () =>
  resolveModelGateway(name, pin, { gateways: listed(gateways) }, 'the judge model')
const VERCEL: GatewayDescriptor = { kind: 'vercel' }
const DIRECT: GatewayDescriptor = { kind: 'direct' }
const OFF: GatewayDescriptor = { kind: 'direct', enabled: false }
const OPENROUTER: GatewayDescriptor = { kind: 'openrouter' }
const VERTEX: GatewayDescriptor = { kind: 'vertex' }
/** What the plan says of Vercel's credentials, at noon on 1 January 2026. */
const oidc = (env: NodeJS.ProcessEnv) => () => {
  const problem = vercelCredentialProblem(env, new Date('2026-01-01T12:00:00Z'))
  if (problem) throw new UsageError(problem)
}
/** What the plan takes from a `vertex()` entry, with these host variables. */
const vertexEntry = (entry: { project?: string }, env: NodeJS.ProcessEnv) => () =>
  vertexSettings(entry, env)
const jwt = (expiresMs: number) =>
  `e30.${Buffer.from(JSON.stringify({ exp: expiresMs / 1000 })).toString('base64url')}.sig`

/**
 * The route reeval's own model call takes for `model` on `gateway` while `secrets` are held from a
 * secrets file, with `env`'s host variables; the secrets are let go afterwards.
 */
const heldModelCall =
  (
    secrets: Record<string, { mode: string; hosts?: string[] }>,
    model: string,
    gateway: GatewayName,
    env: NodeJS.ProcessEnv = {},
  ) =>
  () => {
    const hold = (mode?: string) => {
      const file = join(mkdtempSync(join(tmpdir(), 'reeval-held-')), 'secrets.json')
      const entries = Object.entries(secrets).map(([name, s]) => [
        name,
        { ...(mode ? { mode } : s), value: `held-${name.toLowerCase()}-0123456789` },
      ])
      writeFileSync(file, JSON.stringify({ version: 1, secrets: Object.fromEntries(entries) }))
      const at = { ...env, REEVAL_SECRETS_FILE: file }
      readSecretsFile(at)
      return at
    }
    const at = hold()
    try {
      return judgeRoute(model, at, 'judge model', gateway)
    } finally {
      hold('readable')
    }
  }

/** A directory with one file and an empty subdirectory, for `directory()`, and a Dockerfile. */
export const DIR = mkdtempSync(join(tmpdir(), 'reeval-refusals-'))
writeFileSync(join(DIR, 'a.txt'), 'a')
writeFileSync(join(DIR, 'Dockerfile'), 'FROM debian:bookworm-slim\n')
mkdirSync(join(DIR, 'empty'))
/** Whether `DIR`'s file system holds two names that differ only in case. */
const CASE_INSENSITIVE = existsSync(join(DIR, 'A.TXT'))

/**
 * What `reeval run --dry-run` refuses in a project of `files` on the fake agent, named for its
 * case: for a refusal made from the files it finds, before it loads any.
 */
const cliRefuses = (files: Record<string, string>) => (name: string) => {
  const dir = join(DIR, slug(name))
  for (const [path, text] of Object.entries({
    ...files,
    'reeval.yaml': 'agents: { harness: fake }\nsandbox: { kind: fake }\n',
  })) {
    mkdirSync(dirname(join(dir, path)), { recursive: true })
    writeFileSync(join(dir, path), text)
  }
  const cli = fileURLToPath(new URL('../../dist/cli.js', import.meta.url))
  const { status, stderr } = spawnSync(process.execPath, [cli, 'run', '--dry-run'], {
    cwd: dir,
    env: { ...process.env, NO_COLOR: '1', REEVAL_UI: 'plain', REEVAL_PRICES: 'none' },
    encoding: 'utf8',
  })
  if (status !== 0) throw new UsageError(`exit ${status}: ${stderr.trim()}`)
}

/** What `reeval run` refuses before the first trial, of the config's keys in `env`. */
const keys = (own: object, env: NodeJS.ProcessEnv) => () => {
  const config = resolveConfig(
    { agents: fakeAgent(), sandbox: fakeSandbox(), ...own },
    DIR,
    'reeval.config.ts',
  )
  const missing = missingCredentials(config, env)
  if (missing.length) throw new UsageError(`Missing credentials: ${missing.join('; ')}`)
  const malformed = malformedCredentials(config, env)
  if (malformed.length) throw new UsageError(`Malformed credentials: ${malformed.join(', ')}`)
}

/** Run ids for `reeval run --bundle --resume`: staged here, recorded here, absent, still running. */
const RESUME = {
  staged: '20260101T000000Z_nogit_staged_aaaa',
  recorded: '20260101T000000Z_nogit_recorded_aaaa',
  absent: '20260101T000000Z_nogit_absent_aaaa',
  running: '20260101T000000Z_nogit_running_aaaa',
}
/** `reeval run --bundle --resume <id>` from a directory holding those runs' state. */
const bundleResume = (runId: string) => () => {
  const here = join(DIR, 'bundle-resume')
  const staging = (id: string) => join(here, '.reeval', 'staging', id)
  mkdirSync(staging(RESUME.staged), { recursive: true })
  mkdirSync(staging(RESUME.running), { recursive: true })
  // The test's parent process: alive on this host, and not this one.
  writeFileSync(join(staging(RESUME.running), 'holder'), `${process.ppid}\n${hostname()}\n`)
  mkdirSync(join(here, '.reeval', 'runs'), { recursive: true })
  writeFileSync(join(here, '.reeval', 'runs', `${RESUME.recorded}.json`), '{}\n')
  checkResumeState(here, runId)
}

/** A marketplace whose review entry is a `file:` URL on this machine. */
const hostEntry = () => {
  const dir = join(DIR, 'host-market')
  mkdirSync(join(dir, '.claude-plugin'), { recursive: true })
  writeFileSync(
    join(dir, '.claude-plugin', 'marketplace.json'),
    JSON.stringify({
      name: 'acme',
      plugins: [{ name: 'review', source: { source: 'url', url: 'file:///srv/review' } }],
    }),
  )
  return dir
}

/** What planning an eval with `options` refuses under `secrets: { unbrokered: 'error' }`. */
const strict = (o: unknown) => () => {
  const config = resolveConfig(
    { agents: fakeAgent(), sandbox: fakeSandbox(), secrets: { unbrokered: 'error' } },
    DIR,
    'reeval.config.ts',
  )
  planEval(
    { name: 'e', mode: 'run', groups: [], options: o as never, source: { body: '0'.repeat(64) } },
    { config, suite: null, tags: [], concurrency: 1, file: undefined, order: 0 },
  )
}
/** What planning an eval with `options` refuses under a config's own options and `--trials`. */
const planned =
  (o: unknown, own: object = {}, trials?: number) =>
  () => {
    const config = resolveConfig(
      { agents: fakeAgent(), sandbox: fakeSandbox(), ...own },
      DIR,
      'reeval.config.ts',
    )
    planEval(
      { name: 'e', mode: 'run', groups: [], options: o as never, source: { body: '0'.repeat(64) } },
      { config, suite: null, trials, tags: [], concurrency: 1, file: undefined, order: 0 },
    )
  }
/** What planning an eval refuses with `provider` in the config, over docker() unless `own` names a sandbox. */
const onProvider = (provider: object, own: object = {}) =>
  planned({}, { sandbox: docker(), egress: 'allow-all', ...own, provider })

/** What planning an eval with `options` refuses on a cloud run. */
const plannedOnCloud = (o: unknown) => () => {
  const config = resolveConfig({ agents: fakeAgent() }, DIR, 'reeval.config.ts')
  planEval(
    { name: 'e', mode: 'run', groups: [], options: o as never, source: { body: '0'.repeat(64) } },
    { config, suite: null, tags: [], concurrency: 1, file: undefined, order: 0, target: 'cloud' },
  )
}
/** What planning an eval with `options` refuses inside a group with `group`. */
const plannedUnder = (group: unknown, o: unknown) => () => {
  const config = resolveConfig(
    { agents: fakeAgent(), sandbox: fakeSandbox() },
    DIR,
    'reeval.config.ts',
  )
  planEval(
    {
      name: 'e',
      mode: 'run',
      groups: [{ name: 'g', options: group as never }],
      options: o as never,
      source: { body: '0'.repeat(64) },
    },
    { config, suite: null, tags: [], concurrency: 1, file: undefined, order: 0 },
  )
}
/** An environment with one MCP server on `url` that sends `headers`. */
const mcpHeaders = (url: string, headers: Record<string, unknown>) =>
  defineEnvironment('e', ({ mcp }) => ({ mcp: { docs: mcp.http(url, { headers } as never) } }))

/** An environment with one MCP server on `url` whose Authorization secret sets `hosts`. */
const hostsHeader = (url: string) =>
  defineEnvironment('e', ({ mcp, secret }) => ({
    mcp: {
      docs: mcp.http(url, {
        headers: { Authorization: secret.fromEnv('MCP_TOKEN', { hosts: ['mcp.internal'] }) },
      }),
    },
  }))

/** What `declareTree` checks before it declares anything. */
const tree = (children: unknown) => () => {
  const problem = declarationProblem(children)
  if (problem) throw new UsageError(problem)
}
/** What declaring a tree refuses as it declares it, each in a Python eval file of its own. */
let declaredFiles = 0
const declares = (children: unknown[]) => () =>
  declaresIn(`evals/d${++declaredFiles}.eval.py`, () =>
    declareTree(children as DeclaredNode[], () => async () => {}),
  )
/** A case's name as an eval file's name: `cases: not a list` → `cases-not-a-list`. */
const slug = (name: string) =>
  name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
/**
 * What loading an eval file whose module is `module()` refuses, the file named for its case
 * unless `rel` names it. A worker loads one file; here every case shares one process, so the
 * `defineEval` results made so far are forgotten first.
 */
const loads =
  (module: () => unknown, rel?: string) =>
  (name: string): void => {
    const file = rel ?? `evals/${slug(name)}.eval.ts`
    declaresIn(file, (abs) => {
      ;(globalThis as Record<symbol, unknown>)[Symbol.for('reeval.defined')] = []
      declareDefault(abs, module())
    })
  }
/** What loading an eval file whose default export is `defineEval(spec)` refuses. */
const defines = (spec: object, rel?: string) =>
  loads(() => ({ default: defineEval(spec as never) }), rel)
/** What loading `defineEval(spec)` refuses on a run with `run`'s config or placement. */
const definesOn =
  (run: Partial<RunContext>, spec: object) =>
  (name: string): void =>
    declaresIn(
      `evals/${slug(name)}.eval.ts`,
      (abs) => {
        ;(globalThis as Record<symbol, unknown>)[Symbol.for('reeval.defined')] = []
        declareDefault(abs, { default: defineEval(spec as never) })
      },
      run,
    )
const declaresIn = (
  rel: string,
  declare: (file: string) => void,
  over: Partial<RunContext> = {},
) => {
  const file = join(DIR, rel)
  const run: RunContext = {
    runId: 'r',
    stagingDir: DIR,
    config: resolveConfig({ agents: fakeAgent() }, DIR),
    tags: [],
    concurrency: 1,
    suite: null,
    ...over,
  }
  useEngine({
    registerTest: () => {},
    registerGroup: (_name, _mode, body) => body(),
    getRunContext: () => run,
    collectingFile: () => file,
    declarePlanned: () => {},
  })
  declare(file)
}
/** What defineEval() refuses of its cases, in an eval file of its own. */
const withCases = (options: object, task: (...args: never[]) => unknown = async () => {}) =>
  defines({ ...options, task })
/** What defineEval() refuses under `gate`, in an eval file of its own. */
const gated = (gate: GateOption, options: object) =>
  defines({ gate, ...options, task: async () => {} })
const plainEnv = defineEnvironment('plain', {})
const passes = defineGrader('passes', { grade: () => true })
const also = defineGrader('also', { grade: () => true })
const inDocker = defineGrader('in-docker', { env: docker(), grade: () => true })
const nextEnv = defineEnvironment('next-app', { traits: { stack: 'next' } })
const viteEnv = defineEnvironment('vite-app', { traits: { stack: 'vite' } })
type Pair = {
  case: { key: string }
  environment: { traits: Record<string, unknown> }
  harness: string
}
const skillEnv = defineEnvironment('skill', { rules: 'Use the house style.' })
const group = (name: string, children: unknown[]) => ({
  type: 'group',
  name,
  mode: 'run',
  options: {},
  children,
})
const evalNode = (o: object = {}) => ({
  type: 'eval',
  name: 'e',
  mode: 'run',
  options: {},
  body: 'b1',
  source: { body: '0'.repeat(64) },
  ...o,
})

/** What a runner's trial request is checked against. */
const request =
  (call: unknown, id: unknown = '1') =>
  () => {
    const problem = trialRequestProblem({ id, call })
    if (problem) throw new UsageError(problem)
  }
/** What defineGrader() refuses of a judge grader's spec. */
const judgeGrader = (spec: object) => () => defineGrader('g', spec as never)
const execOptions = (options: unknown) => () => {
  const problem = execOptionsProblem(options)
  if (problem) throw new UsageError(problem)
}
const lifecycle = (problemOf: (value: unknown) => string | undefined, value: unknown) => () => {
  const problem = problemOf(value)
  if (problem) throw new UsageError(problem)
}
const cell = {
  key: 'fake-plain-docker-98d88a',
  harness: 'fake',
  environment: 'plain',
  sandbox: 'docker',
  role: 'baseline',
}
const start = (o: object = {}) =>
  lifecycle(trialStartProblem, {
    type: 'start',
    trial: { id: 'a1b2', cell, n: 1 },
    file: 'evals/greet.eval.ts',
    body: 'greets',
    ...o,
  })
const e1 = defineEnvironment('one', {})
const e2 = defineEnvironment('two', {})
const envData = (spec: unknown) => ({
  kind: 'environment',
  name: 'x',
  layers: [{ name: 'x', spec }],
})

const SERVICE = defineService('payments', { image: 'node:22-slim', port: 8080 })

export const CASES: Record<string, Case[]> = {
  shared: [
    ['duration: setup timeout soon', env({ setup: [{ run: 'ls', timeout: 'soon' }] })],
    ['duration: setup timeout 0', env({ setup: [{ run: 'ls', timeout: 0 }] })],
    ['duration: setup timeout 0s', env({ setup: [{ run: 'ls', timeout: '0s' }] })],
    ['duration: setup timeout -5s', env({ setup: [{ run: 'ls', timeout: '-5s' }] })],
    ['duration: setup timeout 1.5m', env({ setup: [{ run: 'ls', timeout: '1.5m' }] })],
    ['duration: setup timeout 596h', env({ setup: [{ run: 'ls', timeout: '596h' }] })],
    ['duration: setup timeout 597h', env({ setup: [{ run: 'ls', timeout: '597h' }] })],
    ['duration: setup timeout 2^31 ms', env({ setup: [{ run: 'ls', timeout: 2 ** 31 }] })],
    ['duration: config timeout 1000h', config({ timeout: '1000h' })],
    ['duration: budget duration 1000h', config({ budget: { duration: '1000h' } })],
    ['duration: yaml budget duration 1000h', yaml('budget: { duration: 1000h }\n')],
    ['duration: harness startTimeout 1000h', harnesses(fakeAgent({ startTimeout: '1000h' }))],
    [
      'duration: harness startTimeout soon',
      harnesses(fakeAgent({ startTimeout: 'soon' as never })),
    ],
    ['duration: harness startTimeout 2m', harnesses(fakeAgent({ startTimeout: '2m' }))],
  ],
  docker: [
    ['not an object', any(docker, 'x')],
    ['an array', any(docker, [])],
    ['two bases', any(docker, { image: 'x:1', dockerfile: join(DIR, 'Dockerfile') })],
    ['image and from', any(docker, { image: 'x:1', from: 'python:3.12-slim' })],
    ['three bases', any(docker, { image: 'x', from: 'y', dockerfile: join(DIR, 'Dockerfile') })],
    [
      'install with a dockerfile',
      any(docker, { dockerfile: join(DIR, 'Dockerfile'), install: ['x'] }),
    ],
    ['a missing dockerfile', any(docker, { dockerfile: join(DIR, 'nope/Dockerfile') })],
    ['a dockerfile that is a number', any(docker, { dockerfile: 3 })],
    ['an empty dockerfile', any(docker, { dockerfile: ' ' })],
    ['a dockerfile URL', any(docker, { dockerfile: new URL(`file://${join(DIR, 'Dockerfile')}`) })],
    ['an empty install', any(docker, { install: [] })],
    ['install not a list', any(docker, { install: 'apt-get install jq' })],
    ['an install command that is not a command', any(docker, { install: [{ command: 'x' }] })],
    ['an empty install command', any(docker, { install: ['  '] })],
    ['an install command with an extra key', any(docker, { install: [{ run: 'x', cwd: '/' }] })],
    ['a bad install timeout', any(docker, { install: [{ run: 'x', timeout: 'soon' }] })],
    ['a zero install timeout', any(docker, { install: [{ run: 'ls', timeout: 0 }] })],
    ['a negative install timeout', any(docker, { install: [{ run: 'ls', timeout: '-5s' }] })],
    ['an install timeout over 596h', any(docker, { install: [{ run: 'ls', timeout: '1000h' }] })],
    ['steps instead of install', any(docker, { steps: ['x'] })],
    ['user instead of root', any(docker, { user: 'root' })],
    ['an unknown key without a hint', any(docker, { color: 'blue' })],
    ['root that is not a boolean', any(docker, { root: 'yes' })],
    ['a capability that is not a name', any(docker, { capabilities: 'NET_RAW' })],
    ['a lower-case capability', any(docker, { capabilities: ['net_raw'] })],
    ['kvm', any(docker, { devices: ['kvm'] })],
    ['a device path', any(docker, { devices: ['/dev/kvm'] })],
    ['a device path with its permissions', any(docker, { devices: ['/dev/kvm:/dev/kvm:rw'] })],
    ['another device path', any(docker, { devices: ['/dev/sda'] })],
    ['an unknown device name', any(docker, { devices: ['gpu'] })],
    ['devices not a list', any(docker, { devices: 'kvm' })],
    ['device instead of devices', any(docker, { device: ['kvm'] })],
    ['podman: a device path', any(podman, { devices: ['/dev/kvm'] })],
    ['a memory size docker does not take', any(docker, { memory: '4GB' })],
    ['a fractional memory in bytes', any(docker, { memory: 1.5 })],
    ['memorySwap instead of swap', any(docker, { memorySwap: '8g' })],
    ['memswap instead of swap', any(docker, { memswap: '8g' })],
    ['a negative swap', any(docker, { swap: -1 })],
    ['zero CPUs', any(docker, { cpus: 0 })],
    ['infinite CPUs', any(docker, { cpus: Number.POSITIVE_INFINITY })],
    ['a fractional process limit', any(docker, { pids: 10.5 })],
    ['an empty id', any(docker, { id: '' })],
    ['an image that is not a string', any(docker, { image: 3 })],
    ['an empty from', any(docker, { from: ' ' })],
    ['a from with a line break', any(docker, { from: 'node:24\nRUN id' })],
    ['a from with a space', any(docker, { from: 'node:24 AS tools' })],
    ['secrets on the sandbox', any(docker, { env: {} })],
    ['environment on the sandbox', any(docker, { environment: {} })],
    ['an unknown key and a bad value', any(docker, { cpus: 0, mem: '1g' })],
    ['two bad values', any(docker, { pids: 0, root: 'yes' })],
    ['a good one', any(docker, { from: 'node:24', memory: '4g', swap: 0, install: ['ls'] })],
    ['podman: a memory size podman does not take', any(podman, { memory: '4GB' })],
    ['podman: an unknown key', any(podman, { color: 'blue' })],
    ['podman: a good one', any(podman, { from: 'node:24', memory: '4g', install: ['ls'] })],
    ['data: not docker() or fakeSandbox()', options({ sandbox: { kind: 'vm' } })],
    [
      'data: podman with a bad memory',
      options({ sandbox: { kind: 'docker', engine: 'podman', memory: '4GB' } }),
    ],
    ['data: an unknown engine', options({ sandbox: { kind: 'docker', engine: 'lxc' } })],
    ['data: maxConcurrent 0', options({ sandbox: { kind: 'docker', maxConcurrent: 0 } })],
    ['data: a typo', options({ sandbox: { kind: 'docker', memswap: '8g' } })],
    ['data: a bad memory', options({ sandbox: { kind: 'docker', memory: '4GB' } })],
    ['data: a device path', options({ sandbox: { kind: 'docker', devices: ['/dev/kvm'] } })],
    ['data: two bases', options({ sandbox: { kind: 'docker', image: 'a', from: 'b' } })],
    ['data: a bad install step', options({ sandbox: { kind: 'docker', install: [{ run: '' }] } })],
    ['data: in an environment', env({ sandbox: { kind: 'docker', memswap: '8g' } })],
    ['data: fake with a typo', options({ sandbox: { kind: 'fake', dri: '/tmp' } })],
  ],
  tart: [
    ['not an object', any(tart, 'macos')],
    ['no image', any(tart, {})],
    ['an image with a space', any(tart, { image: 'macos sequoia' })],
    ['a dockerfile', any(tart, { image: SEQUOIA, dockerfile: 'Dockerfile' })],
    ['install', any(tart, { image: SEQUOIA, install: ['brew install jq'] })],
    ['root', any(tart, { image: SEQUOIA, root: true })],
    ['devices', any(tart, { image: SEQUOIA, devices: ['kvm'] })],
    ['an unknown key with a hint', any(tart, { image: SEQUOIA, cpu: 4 })],
    ['env on the sandbox', any(tart, { image: SEQUOIA, env: {} })],
    ['fractional CPUs', any(tart, { image: SEQUOIA, cpus: 1.5 })],
    ['a memory size tart does not take', any(tart, { image: SEQUOIA, memory: '8GB' })],
    ['ssh without a key', any(tart, { image: SEQUOIA, ssh: { user: 'admin' } })],
    ['ssh with a missing key', any(tart, { image: SEQUOIA, ssh: { key: join(DIR, 'nope') } })],
    [
      'a good one',
      any(tart, { image: SEQUOIA, cpus: 4, memory: '8g', ssh: { key: join(DIR, 'a.txt') } }),
    ],
    ['three at once', any(tart, { image: SEQUOIA, maxConcurrent: 3 })],
    [
      'data: three at once',
      options({ sandbox: { kind: 'tart', image: SEQUOIA, maxConcurrent: 3 } }),
    ],
    ['data: a typo', options({ sandbox: { kind: 'tart', image: SEQUOIA, cpu: 4 } })],
    ['data: no image', options({ sandbox: { kind: 'tart' } })],
    ['hosts: empty', any(tart, { image: SEQUOIA, hosts: [] })],
    ['hosts: not a list', any(tart, { image: SEQUOIA, hosts: 'mac-studio' })],
    ['hosts: a password', any(tart, { image: SEQUOIA, hosts: ['ci:hunter2@10.0.0.5'] })],
    ['hosts: a port without ssh://', any(tart, { image: SEQUOIA, hosts: ['10.0.0.5:2222'] })],
    ['hosts: a path', any(tart, { image: SEQUOIA, hosts: ['ssh://ci@10.0.0.5/Users/ci'] })],
    ['hosts: a space', any(tart, { image: SEQUOIA, hosts: ['mac studio'] })],
    ['hosts: user in an object host', any(tart, { image: SEQUOIA, hosts: [{ host: 'ci@mac' }] })],
    ['hosts: port 0', any(tart, { image: SEQUOIA, hosts: [{ host: 'mac', port: 0 }] })],
    ['hosts: three vms', any(tart, { image: SEQUOIA, hosts: [{ host: 'mac', vms: 3 }] })],
    [
      'hosts: a relative identityFile',
      any(tart, { image: SEQUOIA, hosts: [{ host: 'mac', identityFile: 'keys/mac' }] }),
    ],
    ['hosts: an unknown key', any(tart, { image: SEQUOIA, hosts: [{ host: 'mac', name: 'm' }] })],
    [
      'hosts: the same Mac twice',
      any(tart, { image: SEQUOIA, hosts: ['runner@mac-mini', 'ssh://runner@mac-mini'] }),
    ],
    [
      'hosts: more at once than they take',
      any(tart, { image: SEQUOIA, hosts: ['a', { host: 'b', vms: 1 }], maxConcurrent: 4 }),
    ],
    [
      'data: hosts with a password',
      options({ sandbox: { kind: 'tart', image: SEQUOIA, hosts: ['ci:pw@mac'] } }),
    ],
    ['plan: under the default proxy', planned({ sandbox: tart({ image: SEQUOIA }) })],
    ['plan: under deny-all', planned({ sandbox: tart({ image: SEQUOIA }), egress: 'deny-all' })],
    ['plan: under allow-all', planned({ sandbox: tart({ image: SEQUOIA }), egress: 'allow-all' })],
    [
      'plan: egress phases',
      planned({
        sandbox: tart({ image: SEQUOIA }),
        egress: { setup: 'allow-all', agent: 'deny-all' },
      }),
    ],
    [
      'plan: cursor',
      planned(
        {},
        {
          agents: cursor({ model: 'composer-2.5' }),
          sandbox: tart({ image: SEQUOIA }),
          egress: 'allow-all',
        },
      ),
    ],
    [
      'plan: pi',
      planned(
        {},
        {
          agents: pi({ model: 'google/gemini-3.8-flash' }),
          sandbox: tart({ image: SEQUOIA }),
          egress: 'allow-all',
        },
      ),
    ],
    [
      'plan: codex',
      planned(
        {},
        {
          agents: codex({ model: 'gpt-5.4-mini' }),
          sandbox: tart({ image: SEQUOIA }),
          egress: 'allow-all',
        },
      ),
    ],
    [
      'plan: claudeCode',
      planned(
        {},
        {
          agents: claudeCode({ model: 'claude-haiku-5-5' }),
          sandbox: tart({ image: SEQUOIA }),
          egress: 'allow-all',
        },
      ),
    ],
    [
      'plan: opencode',
      planned(
        {},
        {
          agents: OPENCODE,
          sandbox: tart({ image: SEQUOIA }),
          egress: 'allow-all',
        },
      ),
    ],
    [
      'plan: goose',
      planned(
        {},
        {
          agents: goose({ model: 'google/gemini-3.8-flash' }),
          sandbox: tart({ image: SEQUOIA }),
          egress: 'allow-all',
        },
      ),
    ],
    [
      'plan: antigravity',
      planned(
        {},
        {
          agents: antigravity({ model: 'gemini-3.8-flash' }),
          sandbox: tart({ image: SEQUOIA }),
          egress: 'allow-all',
        },
      ),
    ],
    [
      'plan: fx',
      planned(
        {},
        {
          agents: fx({ model: 'gpt-5.4-mini' }),
          sandbox: tart({ image: SEQUOIA }),
          egress: 'allow-all',
        },
      ),
    ],
    [
      'plan: grokBuild',
      planned(
        {},
        {
          agents: grokBuild({ model: 'grok-4.6' }),
          sandbox: tart({ image: SEQUOIA }),
          egress: 'allow-all',
        },
      ),
    ],
    [
      'plan: three at once',
      planned({ sandbox: { kind: 'tart', image: SEQUOIA, maxConcurrent: 3 }, egress: 'allow-all' }),
    ],
    ['run: an image Tart lacks', refuse(missingImagesMessage([{ image: SEQUOIA, size: SIZE }]))],
    [
      'run: an image Tart lacks, unsized',
      refuse(missingImagesMessage([{ image: SEQUOIA, size: null }])),
    ],
    [
      'run: two images Tart lacks, one a local VM',
      refuse(
        missingImagesMessage([
          { image: SEQUOIA, size: SIZE },
          { image: 'sequoia-dev', size: null },
        ]),
      ),
    ],
    [
      'image build: no room to pull',
      refuseInfra(pullSpaceMessage([{ image: SEQUOIA, size: SIZE }], SPACE)),
    ],
    [
      'image build: no room to pull, even pruning the cache, one image unsized',
      refuseInfra(
        pullSpaceMessage(
          [
            { image: SEQUOIA, size: SIZE },
            { image: 'ghcr.io/me/private:1', size: null },
          ],
          { ...SPACE, prunable: 12e9, unsized: ['ghcr.io/me/private:1'] },
        ),
      ),
    ],
  ],
  harness: [
    ['cursor without a model', any(cursor, {})],
    ['cursor with an empty model', any(cursor, { model: '' })],
    ['cursor with no options', any(cursor)],
    ['cursor params not strings', any(cursor, { model: 'm', params: { fast: false } })],
    ['cursor params not an object', any(cursor, { model: 'm', params: 'fast' })],
    ['cursor effort empty', any(cursor, { model: 'm', effort: ' ' })],
    ['cursor effort a number', any(cursor, { model: 'm', effort: 3 })],
    ['cursor with a typo', any(cursor, { model: 'm', modle: 'x' })],
    [
      'cursor good',
      any(cursor, { model: 'composer-2.5', params: { fast: 'false' }, effort: 'high' }),
    ],
    ['claudeCode without a model', any(claudeCode, {})],
    ['claudeCode with a bad effort', any(claudeCode, { model: 'sonnet', effort: 'huge' })],
    ['claudeCode with an empty effort', any(claudeCode, { model: 'sonnet', effort: '' })],
    ['claudeCode with a typo', any(claudeCode, { model: 'sonnet', efort: 'high' })],
    [
      'claudeCode effort on a model that takes none',
      any(claudeCode, { model: 'claude-haiku-4-5', effort: 'high' }),
    ],
    [
      'claudeCode effort on an alias for a model that takes none',
      any(claudeCode, { model: 'haiku', effort: 'high' }),
    ],
    ['antigravity without a model', any(antigravity, {})],
    ['antigravity effort a number', any(antigravity, { model: 'g', effort: 1 })],
    [
      'antigravity effort beside an id that names one',
      any(antigravity, { model: 'gemini-3.8-flash-low', effort: 'medium' }),
    ],
    ['opencode without a model', any(opencode, {})],
    ['opencode without a provider', any(opencode, { model: 'gemini-3.8-flash' })],
    ['opencode with an unknown provider', any(opencode, { model: 'nope/model' })],
    ['opencode with a vercel/ id', any(opencode, { model: 'vercel/anthropic/claude-haiku-4.5' })],
    [
      'opencode with an openrouter/ id',
      any(opencode, { model: 'openrouter/anthropic/claude-haiku-4.5' }),
    ],
    ['opencode good', any(opencode, { model: 'google/gemini-3.8-flash' })],
    ['goose with a nested id', any(goose, { model: 'openrouter/google/gemini-3.8-flash' })],
    ['goose without a provider', any(goose, { model: 'gemini-3.8-flash' })],
    ['goose without a model', any(goose, {})],
    [
      'pi with slashes in the model',
      any(pi, { model: 'huggingface/Qwen/Qwen3-Coder-480B-A35B-Instruct' }),
    ],
    ['pi without a provider', any(pi, { model: 'gemini-3.8-flash' })],
    ['pi effort empty', any(pi, { model: 'google/gemini-3.8-flash', effort: '' })],
    ['codex with a provider', any(codex, { model: 'openai/gpt-5.6-luna' })],
    ['codex without a model', any(codex, {})],
    ['grokBuild with a provider', any(grokBuild, { model: 'xai/grok-4.6' })],
    ['grokBuild without a model', any(grokBuild, {})],
    ['grokBuild effort empty', any(grokBuild, { model: 'grok-4.6', effort: '' })],
    ['grokBuild good', any(grokBuild, { model: 'grok-4.6', effort: 'high' })],
    ['fx without a model', any(fx, {})],
    ['fx with an empty model', any(fx, { model: '' })],
    ['fx with a typo', any(fx, { model: 'gpt-4.1', efort: 'high' })],
    ['fx good', any(fx, { model: 'anthropic/claude-sonnet-5' })],
    ['fakeAgent script not a list', any(fakeAgent, { script: 'x' })],
    ['fakeAgent script a flat list', any(fakeAgent, { script: [{ exec: 'ls' }] })],
    ['fakeAgent script step unknown', any(fakeAgent, { script: [[{ run: 'ls' }]] })],
    ['fakeAgent script step two keys', any(fakeAgent, { script: [[{ exec: 'ls', reply: 'x' }]] })],
    ['fakeAgent script write not strings', any(fakeAgent, { script: [[{ write: { a: 1 } }]] })],
    ['fakeAgent script mcp without a tool', any(fakeAgent, { script: [[{ mcp: 'server' }]] })],
    ['fakeAgent script exec not a string', any(fakeAgent, { script: [[{ exec: 1 }]] })],
    ['fakeAgent layout unknown', any(fakeAgent, { layout: 'vim' })],
    ['fakeAgent effort empty', any(fakeAgent, { effort: '' })],
    ['fakeAgent with a typo', any(fakeAgent, { txt: 'x' })],
    ['cursor systemPrompt', any(cursor, { model: 'm', systemPrompt: 'You are X.' })],
    ['codex tools', any(codex, { model: 'gpt-5.4-mini', tools: ['bash'] })],
    ['codex commands', any(codex, { model: 'gpt-5.4-mini', commands: ['npm test'] })],
    ['goose instructions empty', any(goose, { model: 'google/g', instructions: ' ' })],
    ['fakeAgent instructions', any(fakeAgent, { instructions: 'Be brief.' })],
    ['claudeCode tools empty', any(claudeCode, { model: 'sonnet', tools: [] })],
    ['claudeCode tools by native name', any(claudeCode, { model: 'sonnet', tools: ['Bash'] })],
    ['claudeCode commands not a list', any(claudeCode, { model: 'sonnet', commands: 'npm test' })],
    [
      'claudeCode commands without bash in tools',
      any(claudeCode, { model: 'sonnet', tools: ['read'], commands: ['npm test'] }),
    ],
    [
      'claudeCode commands with a shell operator',
      any(claudeCode, { model: 'sonnet', commands: ['npm test && rm -rf .'] }),
    ],
    [
      'pi commands prefix with a trailing space',
      any(pi, { model: 'google/g', commands: ['npm test '] }),
    ],
    ['opencode write without edit', any(opencode, { model: 'anthropic/m', tools: ['write'] })],
    ['pi webSearch', any(pi, { model: 'google/g', tools: ['bash', 'webSearch'] })],
    [
      'claudeCode every option',
      any(claudeCode, {
        model: 'sonnet',
        instructions: 'Be brief.',
        systemPrompt: 'You are X.',
        tools: ['read', 'bash'],
        commands: ['npm test'],
      }),
    ],
    [
      'withOptions an option one agent lacks',
      () =>
        withOptions([claudeCode({ model: 'sonnet' }), codex({ model: 'gpt-5.4-mini' })], {
          tools: ['bash'],
        } as never),
    ],
    [
      'withOptions a tool one agent lacks',
      () =>
        withOptions([claudeCode({ model: 'sonnet' }), pi({ model: 'google/g' })], {
          tools: ['webSearch'],
        } as never),
    ],
    [
      'withOptions what every agent takes',
      () =>
        withOptions([claudeCode({ model: 'sonnet' }), pi({ model: 'google/g' })], {
          tools: ['read', 'bash'],
          commands: ['npm test'],
        }),
    ],
    ['fakeAgent text a number', any(fakeAgent, { text: 3 })],
    ['fakeAgent delayMs over 596h', any(fakeAgent, { delayMs: 2 ** 31 })],
    ['fakeAgent files not strings', any(fakeAgent, { files: { 'a.txt': 1 } })],
    [
      'fakeAgent a tool with an extra key',
      any(fakeAgent, { tools: [{ tool: 't', input: 1, output: 2, okay: true }] }),
    ],
    ['cursor with an empty id', any(cursor, { model: 'm', id: '' })],
    ['codex with a typo far from any option', any(codex, { model: 'gpt', color: 'red' })],
    [
      'fakeAgent good',
      any(fakeAgent, { script: [[{ exec: 'ls' }, { mcp: 's/t' }]], layout: 'pi' }),
    ],
    [
      'claudeCode on boat()',
      onProvider(boat(), { agents: claudeCode({ model: 'claude-haiku-5-5' }) }),
    ],
    ['cursor on boat()', onProvider(boat(), { agents: cursor({ model: 'composer-2.5' }) })],
    [
      'boat() with egress phases',
      onProvider(boat(), {
        agents: cursor({ model: 'composer-2.5' }),
        egress: { setup: 'allow-all', agent: 'deny-all' },
      }),
    ],
    [
      "boat() under egress 'deny-all'",
      onProvider(boat(), { agents: cursor({ model: 'composer-2.5' }), egress: 'deny-all' }),
    ],
    ['boat() reuse not a boolean', any(boat, { reuse: 'yes' })],
    ['boat() trialsPerMachine over 8', any(boat, { trialsPerMachine: 9 })],
    ['boat() trialsPerMachine not whole', any(boat, { trialsPerMachine: 1.5 })],
    [
      'claudeCode sharing a boat() machine',
      onProvider(boat({ trialsPerMachine: 2 }), {
        agents: claudeCode({ model: 'claude-haiku-5-5' }),
      }),
    ],
    [
      'cursor sharing a boat() machine',
      onProvider(boat({ trialsPerMachine: 3, reuse: true }), {
        agents: cursor({ model: 'composer-2.5' }),
      }),
    ],
    ['boat() from, a sandbox option', any(boat, { from: 'python:3.12' })],
    ['boat() image, a sandbox option', any(boat, { image: 'acme/agent:1' })],
    ['boat() install, a sandbox option', any(boat, { install: ['make'] })],
    ['boat() id, a sandbox option', any(boat, { id: 'large' })],
    ['boat() root', any(boat, { root: true })],
    ['boat() as a sandbox', config({ sandbox: boat() })],
    ['boat() as an environment sandbox', env({ sandbox: boat() })],
    ["boat() as an eval's sandbox", options({ sandbox: boat() })],
    [
      'boat() with maxConcurrent 0 as an environment sandbox',
      env({ sandbox: { ...boat(), maxConcurrent: 0 } }),
    ],
    ['docker() as a provider', config({ provider: docker() })],
    ['a provider that is not one', config({ provider: 'boat' })],
    ['boat() provider data with a typo', config({ provider: { ...boat(), tpye: 'large' } })],
    ['a suite with a provider', () => defineSuite('ci', { provider: { kind: 'boat' } } as never)],
    ['boat() maxConcurrent 0', config({ provider: { ...boat(), maxConcurrent: 0 } })],
    ['boat() maxConcurrent -1', config({ provider: { ...boat(), maxConcurrent: -1 } })],
    ['daytona() maxConcurrent 1.5', config({ provider: { ...daytona(), maxConcurrent: 1.5 } })],
    [
      'docker({ root }) on boat()',
      onProvider(boat(), { sandbox: docker({ root: true }), agents: cursor({ model: 'm' }) }),
    ],
    [
      'docker({ devices }) on boat()',
      onProvider(boat(), {
        sandbox: docker({ devices: ['kvm'] }),
        agents: cursor({ model: 'm' }),
      }),
    ],
    [
      'docker({ devices }) on daytona()',
      onProvider(daytona(), {
        sandbox: docker({ devices: ['kvm'] }),
        agents: cursor({ model: 'm' }),
        egress: 'allow-all',
      }),
    ],
    ['boat() devices', any(boat, { devices: ['kvm'] })],
    [
      'docker({ memory, cpus }) on daytona()',
      onProvider(daytona(), {
        sandbox: docker({ memory: '8g', cpus: 4 }),
        agents: cursor({ model: 'm' }),
        egress: 'allow-all',
      }),
    ],
    ['podman() on boat()', onProvider(boat(), { sandbox: podman() })],
    ['tart() on boat()', onProvider(boat(), { sandbox: tart({ image: SEQUOIA }) })],
    [
      'boat() in an image with egress phases',
      onProvider(boat(), {
        sandbox: docker({ from: 'python:3.12-slim' }),
        agents: cursor({ model: 'composer-2.5' }),
        egress: { setup: 'allow-all', agent: 'deny-all' },
      }),
    ],
    [
      'claudeCode sharing a boat() machine in an image',
      onProvider(boat({ trialsPerMachine: 2 }), {
        sandbox: docker({ image: 'acme/agent:1' }),
        agents: claudeCode({ model: 'claude-haiku-5-5' }),
        egress: 'deny-all',
      }),
    ],
    [
      'cursor on daytona()',
      onProvider(daytona(), { agents: cursor({ model: 'composer-2.5' }), egress: 'allow-all' }),
    ],
    [
      "daytona() under egress 'proxy'",
      onProvider(daytona(), { agents: cursor({ model: 'composer-2.5' }), egress: 'proxy' }),
    ],
    [
      "daytona() under egress 'deny-all'",
      onProvider(daytona(), { agents: cursor({ model: 'composer-2.5' }), egress: 'deny-all' }),
    ],
    ['daytona() size unknown', any(daytona, { size: 'huge' })],
    ['daytona() type, a boat() option', any(daytona, { type: 'large' })],
    ['daytona() trialsPerMachine over 8', any(daytona, { trialsPerMachine: 9 })],
    ['daytona() dockerfile, a sandbox option', any(daytona, { dockerfile: './Dockerfile' })],
    ['daytona() root', any(daytona, { root: true })],
    ['daytona() as a sandbox', config({ sandbox: daytona() })],
    ['daytona() as an environment sandbox', env({ sandbox: daytona() })],
    ["daytona() as an eval's sandbox", options({ sandbox: daytona() })],
    [
      'claudeCode sharing a daytona() machine',
      onProvider(daytona({ trialsPerMachine: 2 }), {
        agents: claudeCode({ model: 'claude-haiku-5-5' }),
        egress: 'allow-all',
      }),
    ],
    [
      'cursor on vercel()',
      onProvider(vercel(), { agents: cursor({ model: 'composer-2.5' }), egress: 'deny-all' }),
    ],
    ['vercel() vcpus odd', any(vercel, { vcpus: 3 })],
    ['vercel() slotsPerMachine hint', any(vercel, { slotsPerMachine: 2 })],
    ['vercel() trialsPerMachine over 8', any(vercel, { trialsPerMachine: 9 })],
    ['vercel() empty failoverRegions', any(vercel, { failoverRegions: [] })],
    [
      'vercel() failoverRegions repeats region',
      any(vercel, { region: 'iad1', failoverRegions: ['iad1'] }),
    ],
    ['vercel() from, a sandbox option', any(vercel, { from: 'node:24' })],
    ['vercel() as a sandbox', config({ sandbox: vercel() })],
    ['vercel() as an environment sandbox', env({ sandbox: vercel() })],
    ["vercel() as an eval's sandbox", options({ sandbox: vercel() })],
    [
      'docker({ from }) on vercel() 1:1',
      onProvider(vercel(), {
        sandbox: docker({ from: 'node:24' }),
        agents: cursor({ model: 'composer-2.5' }),
        egress: 'deny-all',
      }),
    ],
    [
      'docker({ install }) on vercel() 1:1',
      onProvider(vercel(), {
        sandbox: docker({ install: ['apt-get install -y jq'] }),
        agents: cursor({ model: 'composer-2.5' }),
        egress: 'deny-all',
      }),
    ],
    [
      'docker({ from }) on vercel() pooled',
      onProvider(vercel({ trialsPerMachine: 2 }), {
        sandbox: docker({ from: 'node:24' }),
        agents: cursor({ model: 'composer-2.5' }),
        egress: 'deny-all',
      }),
    ],
    [
      'cursor on cloud()',
      planned(
        {},
        { agents: cursor({ model: 'composer-2.5' }), sandbox: cloud(), egress: 'allow-all' },
      ),
    ],
    ['cloud() size unknown', any(cloud, { size: 'huge' })],
    ['cloud() type, a boat() option', any(cloud, { type: 'large' })],
    ['cloud() apiKey', any(cloud, { apiKey: 'k' })],
    ['cloud() trialsPerMachine over 8', any(cloud, { trialsPerMachine: 9 })],
    ['cloud() image and from', any(cloud, { image: 'acme/agent:1', from: 'python:3.12' })],
    ['cloud() install empty', any(cloud, { install: [] })],
    ['cloud() dockerfile', any(cloud, { dockerfile: 'Dockerfile' })],
    ['cloud() memory not a size', any(cloud, { memory: 'lots' })],
    [
      'tart() on a cloud run',
      plannedOnCloud({ sandbox: tart({ image: 'macos-base' }), egress: 'allow-all' }),
    ],
    ['podman() on a cloud run', plannedOnCloud({ sandbox: podman() })],
    [
      'docker({ devices }) on a cloud run',
      plannedOnCloud({ sandbox: docker({ devices: ['kvm'] }) }),
    ],
    [
      'opencode mcp: {file:} in an arg',
      mcpOn(OPENCODE, ({ mcp }) => ({
        mcp: { docs: mcp.stdio('node', ['--token', '{file:~/token.txt}']) },
      })),
    ],
    [
      'opencode mcp: {env:} in an env value',
      mcpOn(OPENCODE, ({ mcp }) => ({
        mcp: { docs: mcp.stdio('node', ['srv.js'], { env: { GREETING: 'Hello {env:USER}' } }) },
      })),
    ],
    [
      'opencode mcp: {env:} in the command',
      mcpOn(OPENCODE, ({ mcp }) => ({ mcp: { docs: mcp.stdio('{env:HOME}/srv') } })),
    ],
    [
      'opencode mcp: {env:} in a header',
      mcpOn(OPENCODE, ({ mcp }) => ({
        mcp: { docs: mcp.http('https://x.com/mcp', { headers: { 'X-Token': '{env:TOKEN}' } }) },
      })),
    ],
    [
      'opencode mcp: {file:} in a secret.template',
      mcpOn(OPENCODE, ({ mcp, secret }) => ({
        mcp: {
          docs: mcp.http('https://x.com/mcp', {
            // biome-ignore lint/suspicious/noTemplateCurlyInString: secret.template's syntax
            headers: { a: secret.template('{file:/run/t} ${T}') },
          }),
        },
      })),
    ],
    [
      'opencode mcp: {env:} in the url',
      mcpOn(OPENCODE, ({ mcp }) => ({ mcp: { docs: mcp.http('https://x.com/{env:P}/mcp') } })),
    ],
    [
      'opencode mcp: {env: left open at the end of an arg',
      mcpOn(OPENCODE, ({ mcp }) => ({ mcp: { docs: mcp.stdio('node', ['{env:', 'X}']) } })),
    ],
    [
      'opencode mcp: a server name that is not an identifier',
      mcpOn(OPENCODE, ({ mcp }) => ({ mcp: { 'my-docs': mcp.stdio('node', ['{file:a}']) } })),
    ],
    [
      'opencode mcp: {file:} in a server name',
      mcpOn(OPENCODE, ({ mcp }) => ({ mcp: { 'a{file:/etc/hostname}': mcp.stdio('node') } })),
    ],
    [
      'opencode mcp: {env:} in the env name of a host secret',
      mcpOn(OPENCODE, ({ mcp, secret }) => ({
        mcp: { docs: mcp.stdio('node', [], { env: { '{env:USER}': secret.fromEnv('TOKEN') } }) },
      })),
    ],
    [
      'opencode mcp: {env:} in a header name',
      mcpOn(OPENCODE, ({ mcp }) => ({
        mcp: { docs: mcp.http('https://x.com/mcp', { headers: { 'X-{env:USER}': 'a' } }) },
      })),
    ],
    [
      'opencode mcp: good, with nothing OpenCode substitutes',
      mcpOn(OPENCODE, ({ mcp, secret }) => ({
        mcp: {
          // biome-ignore lint/suspicious/noTemplateCurlyInString: a shell variable, left as written
          files: mcp.stdio('node', ['{env:}', '{file:}', '{ENV:X}', 'env:X', '${HOME}'], {
            env: { TOKEN: secret.fromEnv('HOST_TOKEN') },
          }),
          docs: mcp.http('https://x.com/mcp', { headers: { a: secret({ hosts: ['x.com'] }) } }),
        },
      })),
    ],
    [
      'claude code mcp: {env:} and {file:} left as written',
      mcpOn(claudeCode({ model: 'sonnet' }), ({ mcp }) => ({
        mcp: { docs: mcp.stdio('node', ['{file:a}'], { env: { A: '{env:B}' } }) },
      })),
    ],
    ['data: not a harness', harnesses({ harness: 'vim' })],
    ['data: removed kind key', harnesses({ kind: 'cursor', model: 'm' })],
    ['data: a list item that is a string', harnesses('cursor')],
    ['data: maxConcurrent 0', harnesses({ harness: 'fake', maxConcurrent: 0 })],
    ['data: maxConcurrent 1.5', harnesses({ harness: 'cursor', model: 'm', maxConcurrent: 1.5 })],
    ['data: startTimeout bad', harnesses({ harness: 'cursor', model: 'm', startTimeout: 'soon' })],
    ['data: opencode without a provider', harnesses({ harness: 'opencode', model: 'gemini' })],
    ['data: cursor without a model', harnesses({ harness: 'cursor' })],
    ['data: cursor with a typo', harnesses({ harness: 'cursor', model: 'm', modle: 'x' })],
    [
      'data: claude-code with a bad effort',
      harnesses({ harness: 'claude-code', model: 'm', effort: 'huge' }),
    ],
    ['data: goose with a nested id', harnesses({ harness: 'goose', model: 'a/b/c' })],
    ['data: grok-build with a provider', harnesses({ harness: 'grok-build', model: 'xai/g' })],
    ['data: fx without a model', harnesses({ harness: 'fx' })],
    ['data: fake with a bad layout', harnesses({ harness: 'fake', layout: 'vim' })],
    ['data: fake with a bad script', harnesses({ harness: 'fake', script: [{ exec: 'ls' }] })],
    ['data: good', harnesses({ harness: 'cursor', model: 'm' }, { harness: 'fake', id: 'f' })],
  ],
  judge: [
    ['threshold', options({ judge: { threshold: 0.5 } })],
    ['maxConcurrent 0', options({ judge: { maxConcurrent: 0 } })],
    ['diff in the options', options({ judge: { diff: ['src/'] } })],
    ['contents in the options', options({ judge: { contents: ['a.ts'] } })],
    ['artifacts in the options', options({ judge: { artifacts: true } })],
    ['on in the options', options({ judge: { on: 'x' } })],
    ['turns in the options', options({ judge: { turns: 'all' } })],
    ['state', options({ judge: { state: { diff: true } } })],
    ['grader: diff empty', judgeGrader({ judge: { question: 'Q?', inputs: { diff: [] } } })],
    [
      'grader: diff with an empty pattern',
      judgeGrader({ judge: { question: 'Q?', inputs: { diff: ['src/', ' '] } } }),
    ],
    [
      'grader: contents not a list',
      judgeGrader({ judge: { question: 'Q?', inputs: { contents: 'a.ts' } } }),
    ],
    [
      'grader: trajectory unknown',
      judgeGrader({ judge: { question: 'Q?', inputs: { trajectory: 'all' } } }),
    ],
    [
      'grader: trajectory showing no one',
      judgeGrader({
        judge: { question: 'Q?', inputs: { trajectory: { agent: false, subagents: false } } },
      }),
    ],
    [
      'grader: turns unknown',
      judgeGrader({ judge: { question: 'Q?', inputs: { diff: true, turns: 'first' } } }),
    ],
    [
      'grader: checks a string',
      judgeGrader({ judge: { question: 'Q?', inputs: { checks: 'npm test' } } }),
    ],
    [
      'grader: observations a string',
      judgeGrader({ judge: { question: 'Q?', inputs: { observations: 'orm' } } }),
    ],
    [
      'grader: observations with an empty name',
      judgeGrader({ judge: { question: 'Q?', inputs: { observations: [' '] } } }),
    ],
    ['a typo', options({ judge: { modle: 'google/g' } })],
    ['not an object', options({ judge: 'google/gemini-3.8-flash' })],
    ['maxConcurrent fractional', options({ judge: { maxConcurrent: 1.5 } })],
    ['providerOptions not an object', options({ judge: { providerOptions: 'fast' } })],
    [
      'providerOptions with a non-object provider',
      options({ judge: { providerOptions: { google: 'fast' } } }),
    ],
    ['providerOptions good', options({ judge: { providerOptions: { google: { a: [1] } } } })],
    [
      'good',
      options({
        judge: {
          maxConcurrent: 2,
          providerOptions: { google: { thinkingConfig: { thinkingBudget: 0 } } },
        },
      }),
    ],
    ['config: model without a provider', config({ judge: { model: 'jev' } })],
    ['config: model an object', config({ judge: { model: { specificationVersion: 'v2' } } })],
    [
      'config: fake judge score function',
      config({ judge: { model: { kind: 'fake-judge', score: () => 1 } } }),
    ],
    ['config: threshold', config({ judge: { threshold: 0.7 } })],
    ['config: fake judge', config({ judge: { model: { kind: 'fake-judge', score: 0.9 } } })],
    ['config: a typo', config({ judge: { modle: 'google/gemini-3.8-flash' } })],
    ['config: state', config({ judge: { state: { contents: ['a.ts'] } } })],
    ['config: diff', config({ judge: { diff: true } })],
    ['config: good', config({ judge: { model: 'google/gemini-3.8-flash', maxConcurrent: 2 } })],
    [
      'held: a sandbox key',
      heldModelCall({ ANTHROPIC_API_KEY: { mode: 'sandbox' } }, 'anthropic/claude', 'direct'),
    ],
    [
      'held: a brokered key off the provider host',
      heldModelCall(
        { ANTHROPIC_API_KEY: { mode: 'brokered', hosts: ['api.anthropic.com'] } },
        'anthropic/claude',
        'direct',
        { ANTHROPIC_BASE_URL: 'https://proxy.example.com/v1' },
      ),
    ],
    [
      'held: a brokered gateway key off the gateway host',
      heldModelCall(
        { OPENROUTER_API_KEY: { mode: 'brokered', hosts: ['api.example.com'] } },
        'google/gemini-3.8-flash',
        'openrouter',
      ),
    ],
    [
      'held: a brokered Vercel project token',
      heldModelCall(
        { VERCEL_OIDC_TOKEN: { mode: 'brokered', hosts: ['ai-gateway.vercel.sh'] } },
        'google/gemini-3.8-flash',
        'vercel',
      ),
    ],
    [
      'held: good, a brokered key on its host',
      heldModelCall(
        { AI_GATEWAY_API_KEY: { mode: 'brokered', hosts: ['ai-gateway.vercel.sh'] } },
        'google/gemini-3.8-flash',
        'vercel',
      ),
    ],
    [
      'grader: grade with judge',
      judgeGrader({ judge: { question: 'Q?', inputs: { diff: true } }, grade: () => 1 }),
    ],
    [
      'grader: files on a judge grader',
      judgeGrader({ judge: { question: 'Q?', inputs: { diff: true } }, files: ['a'] }),
    ],
    ['grader: no question', judgeGrader({ judge: { inputs: { diff: true } } })],
    [
      'grader: an unknown spec key',
      judgeGrader({ judge: { question: 'Q?', inputs: { diff: true }, threshold: 0.5 } }),
    ],
    [
      'grader: one answer',
      judgeGrader({ judge: { question: 'Q?', inputs: { diff: true }, answers: ['a'] } }),
    ],
    [
      'grader: model and models',
      judgeGrader({
        judge: { question: 'Q?', inputs: { diff: true }, model: 'google/g', models: ['google/g'] },
      }),
    ],
    [
      'grader: empty models',
      judgeGrader({ judge: { question: 'Q?', inputs: { diff: true }, models: [] } }),
    ],
    [
      'grader: a model with no provider',
      judgeGrader({ judge: { question: 'Q?', inputs: { diff: true }, model: 'gemini' } }),
    ],
    ['grader: no inputs', judgeGrader({ judge: { question: 'Q?' } })],
    [
      'grader: inputs that show nothing',
      judgeGrader({ judge: { question: 'Q?', inputs: { diff: false } } }),
    ],
    ['grader: an unknown input', judgeGrader({ judge: { question: 'Q?', inputs: { dif: true } } })],
    [
      'grader: inputs.reference with no reference',
      judgeGrader({ judge: { question: 'Q?', inputs: { reference: 'whole' } } }),
    ],
    [
      'grader: inputs.reference not whole or diff',
      judgeGrader({ judge: { question: 'Q?', inputs: { reference: 'all' }, reference: 'x' } }),
    ],
    [
      'grader: a reference that is a number',
      judgeGrader({ judge: { question: 'Q?', inputs: { diff: true }, reference: 3 } }),
    ],
    [
      'grader: a missing reference file',
      judgeGrader({
        judge: {
          question: 'Q?',
          inputs: { diff: true },
          reference: { kind: 'file', path: '/nope/x.md' },
        },
      }),
    ],
    [
      'grader: a score map missing an answer',
      judgeGrader({
        judge: { question: 'Q?', inputs: { diff: true }, answers: ['a', 'b'] },
        score: { a: 1 },
      }),
    ],
    [
      'grader: a score over 1',
      judgeGrader({
        judge: { question: 'Q?', inputs: { diff: true } },
        score: { true: 2, false: 0 },
      }),
    ],
    [
      'grader: required answers with no score',
      judgeGrader({
        judge: { question: 'Q?', inputs: { diff: true }, answers: ['a', 'b'] },
        required: true,
      }),
    ],
    [
      'grader: good, answers scored per model',
      judgeGrader({
        judge: {
          question: 'Q?',
          inputs: { diff: true },
          answers: ['a', 'b'],
          models: ['google/g', 'openai/o'],
        },
        score: { a: 1, b: 0 },
      }),
    ],
    [
      'grader: good, a reference per case',
      judgeGrader({
        judge: { question: 'Q?', inputs: { reference: 'diff' }, reference: () => 'x' },
      }),
    ],
    ['grader: judge() options that are not an object', () => judge('Q?', 3 as never)],
  ],
  compare: [
    ['a list', options({ compare: [e1, e2] })],
    ['no variants', options({ compare: { baseline: e1 } })],
    ['variants not a list', options({ compare: { baseline: e1, variants: e1 } })],
    ['empty variants', options({ compare: { baseline: e1, variants: [] } })],
    [
      'a variant that is not an environment',
      options({ compare: { baseline: e1, variants: ['two'] } }),
    ],
    [
      'a baseline that is not an environment',
      options({ compare: { baseline: 'one', variants: [e2] } }),
    ],
    ['no baseline', options({ compare: { variants: [e2] } })],
    ['a control, the old name of baseline', options({ compare: { control: e1, variants: [e2] } })],
    ['a list as the baseline', options({ compare: { baseline: [e1, e2], variants: [e2] } })],
    ['an unknown key', options({ compare: { baseline: e1, variants: [e2], environments: [] } })],
    ['a gate', options({ compare: { baseline: e1, variants: [e2], gate: 'all' } })],
    ['minLift on compare', options({ compare: { baseline: e1, variants: [e2], minLift: 0.1 } })],
    [
      'harness not a list',
      options({ compare: { baseline: e1, variants: [e2], agents: 'cursor' } }),
    ],
    ['compare false', options({ compare: false })],
    [
      'harness with a bad descriptor',
      options({
        compare: { baseline: e1, variants: [e2], agents: [{ harness: 'cursor', modle: 'm' }] },
      }),
    ],
    ['harness with a number', options({ compare: { baseline: e1, variants: [e2], agents: [3] } })],
    [
      'environment beside compare',
      options({ environment: e1, compare: { baseline: e1, variants: [e2] } }),
    ],
    [
      'environment under a group compare',
      plannedUnder(
        { compare: { baseline: e1, variants: [e2] } },
        { environment: defineEnvironment('three', {}) },
      ),
    ],
    [
      "a group's environment, the eval's compare",
      plannedUnder(
        { environment: defineEnvironment('three', {}) },
        { compare: { baseline: e1, variants: [e2] } },
      ),
    ],
    ['a variant that is the baseline', planned({ compare: { baseline: e1, variants: [e1, e2] } })],
    [
      'good',
      options({
        compare: {
          baseline: e1,
          variants: [e2],
          agents: ['fake'],
        },
        gate: minLift(0.1),
      }),
    ],
    [
      'data: a variant with a bad spec',
      options({ compare: { baseline: e1, variants: [envData({ setpu: [] })] } }),
    ],
    [
      'trials best of 3 on a compare',
      planned({ trials: { bestOf: 3 }, compare: { baseline: e1, variants: [e2] } }),
    ],
    [
      'trials best of 3 from the config on a compare',
      planned({ compare: { baseline: e1, variants: [e2] } }, { trials: { bestOf: 3 } }),
    ],
    [
      'trials best of 3 on a compare, its trials replaced',
      planned({ compare: { baseline: e1, variants: [e2] } }, { trials: { bestOf: 3 } }, 2),
    ],
  ],
  questions: [
    ['not a list', options({ questions: 'Which?' })],
    ['a question that is a string', options({ questions: ['Which is cleaner?'] })],
    ['a question that is an empty string', options({ questions: ['  '] })],
    ['a question that is empty', options({ questions: [{ question: ' ' }] })],
    ['a question that is a number', options({ questions: [3] })],
    ['a question with an unknown key', options({ questions: [{ question: 'Q', by: 'm' }] })],
    ['a question without its text', options({ questions: [{ model: 'google/g' }] })],
    [
      'a question model without a provider',
      options({ questions: [{ question: 'Q', model: 'g' }] }),
    ],
    [
      'a question model that is an evaluation model',
      options({ questions: [{ question: 'Q', model: 'typesafe-ai/jev-1.14.0' }] }),
    ],
    ['pairwise false', options({ questions: [{ question: 'Q', pairwise: false }] })],
    ['pairwise string', options({ questions: [{ question: 'Q', pairwise: 'environment' }] })],
    ['removed across', options({ questions: [{ question: 'Q', across: 'environment' }] })],
    ['removed choices', options({ questions: [{ question: 'Q', choices: ['yes', 'no'] }] })],
    ['removed state', options({ questions: [{ question: 'Q', state: { diff: true } }] })],
    ['removed diff', options({ questions: [{ question: 'Q', diff: true }] })],
    ['removed trajectory', options({ questions: [{ question: 'Q', trajectory: true }] })],
    ['removed artifacts', options({ questions: [{ question: 'Q', artifacts: ['home'] }] })],
    ['removed turns', options({ questions: [{ question: 'Q', turns: 'last' }] })],
    ['removed observations', options({ questions: [{ question: 'Q', observations: true }] })],
    [
      'a question twice',
      options({
        questions: ['Q', { question: 'Q' }],
      }),
    ],
    [
      'a question twice with different pairwise',
      options({
        compare: { baseline: e1, variants: [e2] },
        questions: ['Q', { question: 'Q', pairwise: true }],
      }),
    ],
    ['removed question option', options({ question: { model: 'google/g' } })],
    [
      'good: freeform and pairwise',
      options({
        compare: { baseline: e1, variants: [e2] },
        questions: [
          'Why did the failing trials miss the edge case?',
          { question: 'Which diff is cleaner?', pairwise: true },
          { question: 'Which approach used fewer edits?', pairwise: true, model: 'google/g' },
        ],
      }),
    ],
    ['config: questions', config({ questions: ['Why?'] })],
    ['config: removed question option', config({ question: { model: 'google/g' } })],
  ],
  plain: [
    ['target removed', options({ target: { kind: 'regression', threshold: 1 } })],
    ['gate a number', options({ gate: 0.8 })],
    ['gate a word', options({ gate: 'all' })],
    ['gate an unknown kind', options({ gate: { kind: 'regression', threshold: 1 } })],
    ['gate passRate above 1', options({ gate: passRate(1.2) })],
    ['gate passRate below 0', options({ gate: passRate(-0.1) })],
    ['gate minLift above 1', options({ gate: minLift(1.2) })],
    ['gate minLift below 0', options({ gate: minLift(-0.1) })],
    ['gate with an extra key', options({ gate: { ...allPass(), extra: 1 } })],
    ['gate minLift without compare', planned({ gate: minLift(0.1) })],
    ['gate false', options({ gate: false })],
    ['gate good', options({ gate: [passRate(0.5), anyPass()] })],
    ['minScore above 1', options({ minScore: 1.5 })],
    ['minScore below 0', options({ minScore: -0.1 })],
    ['minScore a string', options({ minScore: '0.8' })],
    ['minScore good', options({ minScore: 0.8 })],
    ['revision a fraction', options({ revision: 1.5 })],
    ['revision empty', options({ revision: ' ' })],
    ['revision a boolean', options({ revision: true })],
    ['revision a typo', options({ version: 2 })],
    ['revision a number', options({ revision: 2 })],
    ['revision a string', options({ revision: '2026-10-25' })],
    ['snapshot a string', options({ snapshot: 'yes' })],
    ['snapshot when a string', options({ snapshot: { when: 'always' } })],
    ['snapshot compress a string', options({ snapshot: { compress: 'gzip' } })],
    ['snapshot an unknown key', options({ snapshot: { compres: true } })],
    ['snapshot a typo', options({ snapshots: false })],
    ['snapshot as workspace', options({ workspace: false })],
    ['snapshot turns', options({ snapshot: 'turns' })],
    ['snapshot compressed', options({ snapshot: { when: 'turns', compress: true } })],
    ['yaml: snapshot a number', yaml('snapshot: 0\n')],
    ['yaml: profiles removed', yaml('profiles:\n  pr:\n    trials: 1\n')],
    ['cases in options', options({ cases: [{ key: 'a' }] })],
    ['a bound body', () => bodyHash((async () => {}).bind(null), 'evaluate("e")')],
    ['a case that is not JSON data', () => caseJson({ want: /hi/ }, 'evaluate("e") case "a"')],
    ['egress a list', options({ egress: ['api.example.com'] })],
    ['egress a string', options({ egress: 'none' })],
    ['egress deny key', options({ egress: { deny: ['x.com'] } })],
    ['egress hosts key', options({ egress: { hosts: ['x.com'] } })],
    ['egress an unknown key', options({ egress: { allow: [], via: 'proxy' } })],
    ['egress allow not a list', options({ egress: { allow: 'x.com' } })],
    ['egress a URL', options({ egress: { allow: ['https://x.com/a'] } })],
    ['egress a port', options({ egress: { allow: ['x.com:443'] } })],
    ['egress a wildcard TLD', options({ egress: { allow: ['*.com'] } })],
    ['egress a wildcard address', options({ egress: { allow: ['*.1.2.3'] } })],
    ['egress not a host', options({ egress: { allow: ['a b'] } })],
    [
      'egress good',
      options({ egress: { allow: ['api.example.com', '*.example.org', '1.2.3.4'] } }),
    ],
    ['egress in an environment', env({ egress: ['x.com'] })],
    ['egress phases beside allow', options({ egress: { allow: ['x.com'], agent: 'deny-all' } })],
    ['egress no phase', options({ egress: {} })],
    ['egress a checks phase', options({ egress: { setup: 'allow-all', checks: 'deny-all' } })],
    ['egress an install phase', options({ egress: { install: 'allow-all', agent: 'deny-all' } })],
    ['egress a phase typo', options({ egress: { setup: 'allow-all', agnt: 'deny-all' } })],
    ['egress a bad setup policy', options({ egress: { setup: 'none', agent: 'deny-all' } })],
    [
      'egress a bad agent host',
      options({ egress: { setup: 'allow-all', agent: { allow: ['x.com:443'] } } }),
    ],
    [
      'egress phases good',
      options({ egress: { setup: 'allow-all', agent: { allow: ['api.example.com'] } } }),
    ],
    ['egress phases in an environment', env({ egress: { setup: ['x.com'] } })],
    [
      'plan: egress phases on fakeSandbox() restrict the agent',
      planned({ egress: { setup: 'allow-all', agent: 'deny-all' } }),
    ],
    ['env not an object', options({ env: 'A=1' })],
    ['env a bad name', options({ env: { 'A-B': '1' } })],
    ['env a number', options({ env: { A: 1 } })],
    ['env a literal secret', options({ env: { API_KEY: 'sk-123' } })],
    ['env a secret', options({ env: { API_KEY: { kind: 'secret' } } })],
    ['env in an environment', env({ env: { A: 1 } })],
    [
      'secret to unknown',
      helpers(({ secret }) => ({ env: { A_KEY: secret({ to: 'host' as never }) } })),
    ],
    ['secret hosts empty', helpers(({ secret }) => ({ env: { A_KEY: secret({ hosts: [] }) } }))],
    [
      'secret hosts a URL',
      helpers(({ secret }) => ({ env: { A_KEY: secret({ hosts: ['https://x.com'] }) } })),
    ],
    [
      'secret in without hosts',
      helpers(({ secret }) => ({ env: { A_KEY: secret({ in: ['query'] }) } })),
    ],
    [
      'secret in unknown',
      helpers(({ secret }) => ({
        env: { A_KEY: secret({ hosts: ['x.com'], in: ['cookie' as never] }) },
      })),
    ],
    [
      'secret in empty',
      helpers(({ secret }) => ({ env: { A_KEY: secret({ hosts: ['x.com'], in: [] }) } })),
    ],
    [
      'secret.fromEnv a bad name',
      helpers(({ secret }) => ({ env: { A_KEY: secret.fromEnv('a-b') } })),
    ],
    [
      'secret.fromEnv an OpenTelemetry variable',
      helpers(({ secret }) => ({ env: { A_KEY: secret.fromEnv('OTEL_EXPORTER_OTLP_HEADERS') } })),
    ],
    ['env: an OpenTelemetry variable', helpers(() => ({ env: { otel_service_name: 'agent' } }))],
    [
      'mcp.stdio env: an OpenTelemetry variable',
      helpers(({ mcp }) => ({
        mcp: { docs: mcp.stdio('node', [], { env: { OTEL_EXPORTER_OTLP_ENDPOINT: 'x' } }) },
      })),
    ],
    [
      'mcp.http header: a bare secret named for an OpenTelemetry variable',
      helpers(({ mcp, secret }) => ({
        mcp: {
          docs: mcp.http('https://mcp.example.com', {
            headers: { OTEL_EXPORTER_OTLP_HEADERS: secret() },
          }),
        },
      })),
    ],
    ['options env: an OpenTelemetry variable', options({ env: { OTEL_SERVICE_NAME: 'agent' } })],
    [
      'secret good',
      helpers(({ secret }) => ({
        env: {
          A_KEY: secret.fromEnv('B', { hosts: secret.hosts.gemini, in: ['header', 'query'] }),
        },
      })),
    ],
    ['data: secret with a typo', options({ env: { A_KEY: { kind: 'secret', host: ['x.com'] } } })],
    ['data: secret to unknown', options({ env: { A_KEY: { kind: 'secret', to: 'host' } } })],
    [
      'data: secret with a URL host',
      options({ env: { A_KEY: { kind: 'secret', hosts: ['https://x.com'] } } }),
    ],
    [
      'data: secret in without hosts',
      options({ env: { A_KEY: { kind: 'secret', in: ['query'] } } }),
    ],
    ['data: secret from a bad name', options({ env: { A_KEY: { kind: 'secret', from: 'a-b' } } })],
    [
      'data: secret good',
      options({ env: { A_KEY: { kind: 'secret', from: 'B', hosts: ['x.com'], in: ['body'] } } }),
    ],
    [
      'skill placement unknown',
      helpers(({ skill }) => ({
        skills: [skill.registry('o/r@s', { placement: 'home' as never })],
      })),
    ],
    [
      'skill exclude not a list',
      helpers(({ skill }) => ({
        skills: [skill.git('github:o/r', { exclude: 'evals' as never })],
      })),
    ],
    [
      'skill exclude an empty path',
      helpers(({ skill }) => ({ skills: [skill.npm('pkg@1', { exclude: ['/'] })] })),
    ],
    ['skill.git without a repo', helpers(({ skill }) => ({ skills: [skill.git('')] }))],
    [
      'skill.git with credentials',
      helpers(({ skill }) => ({
        skills: [skill.git('https://deploy:secret@github.com/acme/skills.git')],
      })),
    ],
    [
      'skill.git with a token as the username',
      helpers(({ skill }) => ({ skills: [skill.git('https://token@github.com/acme/skills')] })),
    ],
    [
      'skill.npm tarball URL with credentials',
      helpers(({ skill }) => ({
        skills: [skill.npm('https://ci:token@npm.example.com/skills-1.0.0.tgz')],
      })),
    ],
    [
      'skill.npm git+https with a token',
      helpers(({ skill }) => ({
        skills: [skill.npm('git+https://token@github.com/acme/skills.git#v1')],
      })),
    ],
    [
      'skill.npm git+ssh with a password',
      helpers(({ skill }) => ({
        skills: [skill.npm('git+ssh://git:secret@github.com/acme/skills.git#v1')],
      })),
    ],
    [
      'skill.npm URL specs without credentials',
      helpers(({ skill }) => ({
        skills: [
          skill.npm('git+ssh://git@github.com/acme/skills.git#v1'),
          skill.npm('git+https://github.com/acme/skills.git#v1'),
          skill.npm('https://npm.example.com/skills-1.0.0.tgz'),
          skill.npm('github:acme/skills#v1'),
          skill.npm('npm:@acme/skills@1.0.0'),
        ],
      })),
    ],
    [
      'skill.registry a bad id',
      helpers(({ skill }) => ({ skills: [skill.registry('owner/repo')] })),
    ],
    ['skills not from the helper', env({ skills: ['./skills'] })],
    ['skills not a list', env({ skills: 'x' })],
    [
      'skill good',
      helpers(({ skill }) => ({
        skills: [skill.inline({ name: 'n', description: 'd', content: 'c' })],
      })),
    ],
    [
      'data: skill with a typo',
      env({
        skills: [
          { kind: 'skill', source: 'registry', id: 'o/r@s', placement: 'harness', verison: '1' },
        ],
      }),
    ],
    [
      'data: skill with an unknown source',
      env({ skills: [{ kind: 'skill', source: 'ftp', placement: 'harness' }] }),
    ],
    [
      'data: skill.git with credentials',
      env({
        skills: [
          {
            kind: 'skill',
            source: 'git',
            repo: 'https://deploy:secret@github.com/acme/skills.git',
            placement: 'harness',
          },
        ],
      }),
    ],
    [
      'data: skill.npm with credentials',
      env({
        skills: [
          {
            kind: 'skill',
            source: 'npm',
            spec: 'git+https://token@github.com/acme/skills.git#v1',
            path: 'skills',
            placement: 'harness',
          },
        ],
      }),
    ],
    [
      'plugin only an unknown part',
      helpers(({ plugin }) => ({
        plugins: [plugin.local('.', { only: ['apps' as never] })],
      })),
    ],
    [
      'plugin only empty',
      helpers(({ plugin }) => ({ plugins: [plugin.local('.', { only: [] })] })),
    ],
    [
      'plugin option with a typo',
      helpers(({ plugin }) => ({
        plugins: [plugin.git('github:o/r', { refs: 'v1' } as never)],
      })),
    ],
    [
      'plugin build not a command',
      helpers(({ plugin }) => ({ plugins: [plugin.npm('pkg@1', { build: 3 as never })] })),
    ],
    ['plugin.git without a repo', helpers(({ plugin }) => ({ plugins: [plugin.git('')] }))],
    [
      'plugin.git with credentials',
      helpers(({ plugin }) => ({
        plugins: [plugin.git('https://user:token@github.com/o/r')],
      })),
    ],
    ['plugin.npm without a spec', helpers(({ plugin }) => ({ plugins: [plugin.npm('')] }))],
    [
      'plugin.npm URL with credentials',
      helpers(({ plugin }) => ({
        plugins: [plugin.npm('https://ci:token@npm.example.com/review-1.0.0.tgz')],
      })),
    ],
    [
      'plugin.npm git+https with a token',
      helpers(({ plugin }) => ({
        plugins: [plugin.npm('git+https://token@github.com/acme/review.git#v1')],
      })),
    ],
    [
      'plugin.marketplace npm URL with credentials',
      helpers(({ plugin }) => ({
        plugins: [plugin.marketplace('lint@npm:https://ci:token@npm.example.com/tools.tgz')],
      })),
    ],
    [
      'plugin.marketplace without a name',
      helpers(({ plugin }) => ({ plugins: [plugin.marketplace('github:acme/agent-plugins')] })),
    ],
    [
      'plugin.marketplace name not kebab-case',
      helpers(({ plugin }) => ({ plugins: [plugin.marketplace('Lint@github:acme/tools')] })),
    ],
    [
      'plugin.marketplace ref on npm',
      helpers(({ plugin }) => ({
        plugins: [plugin.marketplace('lint@npm:@acme/plugins@2.0.0', { ref: 'v1' })],
      })),
    ],
    [
      'plugin.marketplace tree URL',
      helpers(({ plugin }) => ({
        plugins: [plugin.marketplace('lint@https://github.com/acme/tools/tree/v1/market')],
      })),
    ],
    [
      'plugin.marketplace option with a typo',
      helpers(({ plugin }) => ({
        plugins: [plugin.marketplace('lint@github:acme/tools', { path: 'x' } as never)],
      })),
    ],
    [
      'plugin.marketplace with credentials',
      helpers(({ plugin }) => ({
        plugins: [plugin.marketplace('lint@https://user:token@github.com/acme/tools')],
      })),
    ],
    [
      'plugin.marketplace good',
      helpers(({ plugin }) => ({
        plugins: [
          plugin.marketplace('lint@github:acme/tools', { ref: 'v3', only: ['skills'] }),
          plugin.marketplace('format@npm:@acme/plugins@2.0.0'),
        ],
      })),
    ],
    [
      'marketplace entry on this machine, from a remote marketplace',
      () =>
        readMarketplace(hostEntry(), 'call', 'https://git.example.com/acme/plugins.git', 'review'),
    ],
    [
      'marketplace entry on this machine, from a local marketplace',
      () => readMarketplace(hostEntry(), 'call', 'market', 'review', true),
    ],
    ['plugins not from the helper', env({ plugins: ['./plugins/review'] })],
    ['plugins not a list', env({ plugins: 'x' })],
    [
      'plugin good',
      helpers(({ plugin }) => ({
        plugins: [
          plugin.local('.', { only: ['skills'] }),
          plugin.git('github:o/r', { ref: 'v1', path: 'plugins/review' }),
          plugin.npm('pkg@1', { only: ['mcp'], build: ['npm ci', 'npm run build'] }),
        ],
      })),
    ],
    [
      'data: plugin with a typo',
      env({ plugins: [{ kind: 'plugin', source: 'local', path: '/p', onyl: ['skills'] }] }),
    ],
    [
      'data: plugin with an unknown source',
      env({ plugins: [{ kind: 'plugin', source: 'zip', name: 'x' }] }),
    ],
    [
      'data: plugin.git with credentials',
      env({
        plugins: [{ kind: 'plugin', source: 'git', repo: 'https://user:token@github.com/o/r' }],
      }),
    ],
    [
      'data: plugin.npm with credentials',
      env({
        plugins: [
          { kind: 'plugin', source: 'npm', spec: 'https://ci:token@npm.example.com/r.tgz' },
        ],
      }),
    ],
    [
      'data: plugin.marketplace with credentials',
      env({
        plugins: [
          {
            kind: 'plugin',
            source: 'marketplace',
            name: 'lint',
            marketplace: { source: 'git', repo: 'https://user:token@github.com/acme/tools' },
          },
        ],
      }),
    ],
    [
      'data: plugin.marketplace npm with credentials',
      env({
        plugins: [
          {
            kind: 'plugin',
            source: 'marketplace',
            name: 'lint',
            marketplace: { source: 'npm', spec: 'https://ci:token@npm.example.com/tools.tgz' },
          },
        ],
      }),
    ],
    [
      'data: plugin marketplace without its source',
      env({ plugins: [{ kind: 'plugin', source: 'marketplace', name: 'x' }] }),
    ],
    [
      'data: plugin marketplace with a typo',
      env({
        plugins: [
          {
            kind: 'plugin',
            source: 'marketplace',
            name: 'x',
            marketplace: { source: 'git', repo: 'github:o/r', rev: 'v1' },
          },
        ],
      }),
    ],
    [
      'data: plugin build empty',
      env({ plugins: [{ kind: 'plugin', source: 'npm', spec: 'pkg@1', build: [] }] }),
    ],
    [
      'plugin build from the source root',
      helpers(({ plugin }) => ({
        plugins: [
          plugin.git('github:o/r', { path: 'plugins/review', build: { run: 'pnpm i', cwd: '.' } }),
        ],
      })),
    ],
    [
      'plugin build cwd outside the source',
      helpers(({ plugin }) => ({
        plugins: [plugin.git('github:o/r', { build: { run: 'make', cwd: '../x' } })],
      })),
    ],
    [
      'plugin build with an unknown key',
      helpers(({ plugin }) => ({
        plugins: [plugin.npm('pkg@1', { build: { run: 'make', dir: '.' } as never })],
      })),
    ],
    [
      'plugin build without run',
      helpers(({ plugin }) => ({
        plugins: [plugin.npm('pkg@1', { build: { cwd: '.' } as never })],
      })),
    ],
    [
      'data: plugin build cwd absolute',
      env({
        plugins: [
          { kind: 'plugin', source: 'npm', spec: 'pkg@1', build: { run: 'make', cwd: '/src' } },
        ],
      }),
    ],
    [
      'plugin build on the fake sandbox',
      build(
        { kind: 'plugin', source: 'npm', spec: 'pkg@1', build: 'make' },
        fakeSandbox(),
        'review',
      ),
    ],
    [
      'plugin build on the fake sandbox, before its manifest is read',
      build({ kind: 'plugin', source: 'git', repo: 'github:o/r', build: 'make' }, fakeSandbox()),
    ],
    [
      'plugin build on docker',
      build({ kind: 'plugin', source: 'npm', spec: 'pkg@1', build: 'make' }, docker(), 'review'),
    ],
    ['mcp.stdio without a command', helpers(({ mcp }) => ({ mcp: { s: mcp.stdio('') } }))],
    ['mcp not from the helper', env({ mcp: { s: { command: 'npx' } } })],
    [
      'mcp good',
      helpers(({ mcp, secret }) => ({
        mcp: {
          s: mcp.http('https://x.com/mcp', {
            // biome-ignore lint/suspicious/noTemplateCurlyInString: secret.template's syntax
            headers: { a: secret.template('Bearer ${T}') },
          }),
        },
      })),
    ],
    [
      'data: mcp stdio without args',
      env({ mcp: { s: { kind: 'mcp', transport: 'stdio', command: 'npx' } } }),
    ],
    [
      'data: mcp with a bad transport',
      env({ mcp: { s: { kind: 'mcp', transport: 'ws', url: 'wss://x' } } }),
    ],
    [
      'data: mcp http with a bad url',
      env({ mcp: { s: { kind: 'mcp', transport: 'http', url: 'not a url', headers: {} } } }),
    ],
    [
      'data: mcp http good',
      env({
        mcp: {
          s: { kind: 'mcp', transport: 'http', url: 'https://x.com/mcp', headers: { a: 'b' } },
        },
      }),
    ],
    ['file with backslashes', env({ files: { 'a\\b.txt': 'x' } })],
    ['file absolute', env({ files: { '/etc/x': 'x' } })],
    ['file with ..', env({ files: { '../x': 'x' } })],
    ['file a number', env({ files: { 'a.txt': 1 } })],
    [
      'file good',
      helpers(({ file }) => ({ files: { 'a.txt': file(join(DIR, 'a.txt')), '~/b': 'b' } })),
    ],
    ['data: file with a typo', env({ files: { 'a.txt': { kind: 'file', pth: '/a' } } })],
    ['rules a number', env({ rules: 3 })],
    ['directory without a path', helpers(({ directory }) => ({ files: directory('') }))],
    [
      'directory options not an object',
      helpers(({ directory }) => ({ files: directory(DIR, 'x' as never) })),
    ],
    [
      'directory ignore',
      helpers(({ directory }) => ({ files: directory(DIR, { ignore: ['x'] } as never) })),
    ],
    [
      'directory into absolute',
      helpers(({ directory }) => ({ files: directory(DIR, { into: '/abs' }) })),
    ],
    [
      'directory glob not a list',
      helpers(({ directory }) => ({ files: directory(DIR, { glob: 'x' as never }) })),
    ],
    [
      'directory defaultIgnores a string',
      helpers(({ directory }) => ({ files: directory(DIR, { defaultIgnores: 'no' as never }) })),
    ],
    ['directory missing', helpers(({ directory }) => ({ files: directory(join(DIR, 'nope')) }))],
    ['directory a file', helpers(({ directory }) => ({ files: directory(join(DIR, 'a.txt')) }))],
    ['directory empty', helpers(({ directory }) => ({ files: directory(join(DIR, 'empty')) }))],
    ['git without a repo', helpers(({ git }) => ({ workspace: git('') }))],
    [
      'git with a password',
      helpers(({ git }) => ({ workspace: git('https://u:p@github.com/o/r') })),
    ],
    [
      'git options not an object',
      helpers(({ git }) => ({ workspace: git('github:o/r', 'main' as never) })),
    ],
    [
      'git branch',
      helpers(({ git }) => ({ workspace: git('github:o/r', { branch: 'main' } as never) })),
    ],
    ['git ref an option', helpers(({ git }) => ({ workspace: git('github:o/r', { ref: '-x' }) }))],
    [
      'git path with ..',
      helpers(({ git }) => ({ workspace: git('github:o/r', { path: '../x' }) })),
    ],
    [
      'git init a string',
      helpers(({ git }) => ({ workspace: git('github:o/r', { init: 'yes' as never }) })),
    ],
    [
      'git token a token',
      helpers(({ git }) => ({ workspace: git('https://github.com/o/r', { token: 'ghp_abc' }) })),
    ],
    [
      'git token over ssh',
      helpers(({ git }) => ({
        workspace: git('git@github.com:o/r.git', { token: 'GITHUB_TOKEN' }),
      })),
    ],
    [
      'git good',
      helpers(({ git }) => ({
        workspace: git('https://github.com/o/r', {
          ref: 'v1.0.0',
          path: 'app/',
          token: 'GH_TOKEN',
        }),
      })),
    ],
    ['workspace not from git', env({ workspace: 'https://github.com/o/r' })],
    [
      'data: workspace with a typo',
      env({ workspace: { kind: 'git', repo: 'r', url: 'r', rf: 'main' } }),
    ],
    [
      'data: workspace with a literal token',
      env({ workspace: { kind: 'git', repo: 'r', url: 'r', token: 'ghp_abc-123' } }),
    ],
    ['data: workspace good', env({ workspace: { kind: 'git', repo: 'r', url: 'r', ref: 'v1' } })],
    [
      'data: workspace with credentials',
      env({
        workspace: {
          kind: 'git',
          repo: 'github:o/r',
          url: 'https://x-access-token:secret@github.com/o/r.git',
        },
      }),
    ],
  ],
  environment: [
    ['a bad name', any(defineEnvironment, 'a b', {})],
    ['not an object', any(defineEnvironment, 'e', 'x')],
    ['a callback returning a Promise', any(defineEnvironment, 'e', async () => ({}))],
    ['an image field', env({ image: 'node:22' })],
    ['an image field with steps', env({ image: ['npm i'] })],
    ['install beside the sandbox', env({ install: ['x'] })],
    ['steps instead of setup', env({ steps: ['x'] })],
    ['an unknown field', env({ color: 'blue' })],
    ['traits: tags instead of traits', env({ tags: { stack: 'next' } })],
    ['traits: not an object', env({ traits: ['next'] })],
    ['traits: a bad key', env({ traits: { Stack: 'next' } })],
    ['traits: a number value', env({ traits: { stack: 15 } })],
    ['traits: an empty list', env({ traits: { auth: [] } })],
    ['traits: a repeated value', env({ traits: { auth: ['clerk', 'clerk'] } })],
    [
      'traits: too many',
      env({ traits: Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`t${i}`, 'x'])) }),
    ],
    ['a sandbox that is not one', env({ sandbox: 'docker' })],
    ['a sandbox maxConcurrent 0', env({ sandbox: { kind: 'fake', maxConcurrent: 0 } })],
    [
      'a missing dockerfile as data',
      env({ sandbox: { kind: 'docker', dockerfile: join(DIR, 'nope/Dockerfile') } }),
    ],
    [
      'a dockerfile as data',
      env({ sandbox: { kind: 'docker', dockerfile: join(DIR, 'Dockerfile') } }),
    ],
    ['setup not a list', env({ setup: 'npm i' })],
    ['a setup step that is empty', env({ setup: [' '] })],
    ['a setup step with an extra key', env({ setup: [{ run: 'x', env: {} }] })],
    ['a setup step cwd empty', env({ setup: [{ run: 'x', cwd: '' }] })],
    ['a setup step that is a number', env({ setup: [3] })],
    ['extend a bad name', () => e1.extend('a b', {})],
    ['extend an unknown field', () => e1.extend('c', { color: 'blue' } as never)],
    [
      'good',
      env({
        sandbox: { kind: 'fake' },
        setup: ['ls', { run: 'x', timeout: '1m', cwd: 'app' }],
        rules: '# rules',
        files: { 'a.txt': 'a' },
      }),
    ],
    ['options: plural environments removed', options({ environments: e1 })],
    ['options: a list', options({ environment: [e1, e2] })],
    ['options: an empty list', options({ environment: [] })],
    ['options: a function that keeps none', planned({ environment: () => [] })],
    ['config: an empty list', planned({}, { environment: [] })],
    ['options: a list with a non-environment', options({ environment: [e1, 'two'] })],
    ['options: two named the same', planned({ environment: [e1, e1] })],
    ['options: add and only', options({ environment: { add: e2, only: 'one' } })],
    ['options: only, no names', options({ environment: { only: [] } })],
    ['options: only an environment not inherited', planned({ environment: { only: 'nope' } })],
    ['options: not an environment', options({ environment: 'one' })],
    ['data: a typo in a layer', options({ environment: envData({ setpu: [] }) })],
    ['data: a bad setup step', options({ environment: envData({ setup: [{ run: '' }] }) })],
    [
      'data: a skill URL with a token in a layer',
      options({
        environment: envData({
          skills: [
            {
              kind: 'skill',
              source: 'git',
              repo: 'https://token@github.com/acme/skills.git',
              placement: 'harness',
            },
          ],
        }),
      }),
    ],
    [
      'data: a layer without a spec',
      options({ environment: { kind: 'environment', name: 'x', layers: [{ name: 'x' }] } }),
    ],
    [
      'data: a bad name',
      options({ environment: { kind: 'environment', name: 'a b', layers: [] } }),
    ],
    ['data: good', options({ environment: envData({ setup: ['ls'], files: { 'a.txt': 'a' } }) })],
  ],
  config: [
    ['graders: not a list', config({ graders: 'turns' })],
    ['graders: a defineGrader grader', config({ graders: [passes] })],
    [
      'graders: a judge grader',
      config({ graders: [judge('Q?', { inputs: { diff: true }, model: 'google/g' })] }),
    ],
    ['graders: a score function', () => config({ graders: [turns({ score: () => 1 })] })()],
    ['graders: an unknown built-in', config({ graders: [{ builtin: 'lints' }] })],
    [
      'graders: a built-in named like a prototype key',
      config({ graders: [{ builtin: 'toString' }] }),
    ],
    ['graders: a built-in named __proto__', config({ graders: [{ builtin: '__proto__' }] })],
    ['graders: a built-in named constructor', config({ graders: [{ builtin: 'constructor' }] })],
    ['graders: data with a score', config({ graders: [{ builtin: 'turns', score: 1 }] })],
    ['graders: data args not a list', config({ graders: [{ builtin: 'ran', args: 'npm' }] })],
    [
      'graders: data args the factory refuses',
      config({ graders: [{ builtin: 'page-status', args: ['home', 700] }] }),
    ],
    ['graders: two named alike', () => config({ graders: [turns(), { builtin: 'turns' }] })()],
    [
      'graders: a suite with a predicate grader',
      () =>
        config({
          suites: [defineSuite('ci', { graders: [observed('ok', (v) => v === true)] })],
        })(),
    ],
    [
      'graders: data accepted',
      config({
        graders: [{ builtin: 'ran', args: [{ regexp: 'npm test', flags: 'i' }], weight: 2 }],
      }),
    ],
    [
      "unbrokered 'error': a plain MCP header named like a credential",
      strict({
        environment: mcpHeaders('https://mcp.example.com', { Authorization: 'Bearer abc123' }),
      }),
    ],
    [
      "unbrokered 'error': a plain MCP header with a token's shape, on http://",
      strict({
        environment: mcpHeaders('http://localhost:4000', {
          'X-Trace': 'ghp_0123456789abcdefghijABCDEFGHIJ0123456789',
        }),
      }),
    ],
    [
      "unbrokered 'error': a plain MCP header from a declaration tree",
      strict({
        environment: {
          kind: 'environment',
          name: 'e',
          layers: [
            {
              name: 'e',
              spec: {
                mcp: {
                  docs: {
                    kind: 'mcp',
                    transport: 'http',
                    url: 'https://mcp.example.com',
                    headers: { 'x-session-token': 'abc123' },
                  },
                },
              },
            },
          ],
        },
      }),
    ],
    [
      "unbrokered 'error': a plain env string with a token's shape",
      strict({ env: { UPSTREAM: 'ghp_0123456789abcdefghijABCDEFGHIJ0123456789' } }),
    ],
    [
      "unbrokered 'error': a plain stdio MCP env string named like a credential",
      strict({
        environment: defineEnvironment('e', ({ mcp }) => ({
          mcp: { db: mcp.stdio('db', [], { env: { DB_PASSWORD: 'hunter2-hunter2' } }) },
        })),
      }),
    ],
    [
      "unbrokered 'error': a stdio MCP env path named like a credential",
      strict({
        environment: defineEnvironment('e', ({ mcp }) => ({
          mcp: {
            gcp: mcp.stdio('bq', [], {
              env: {
                GOOGLE_APPLICATION_CREDENTIALS: '/secrets/sa.json',
                TOKEN_ENDPOINT: 'https://oauth2.googleapis.com/token',
              },
            }),
          },
        })),
      }),
    ],
    [
      "unbrokered 'error': a plain env connection string with a password",
      strict({ env: { DATABASE_URL: 'postgres://app:hunter2@db:5432/app' } }),
    ],
    [
      "unbrokered 'error': an ordinary plain env string",
      strict({ env: { NODE_ENV: 'production' } }),
    ],
    [
      "unbrokered 'error': a neutral plain MCP header",
      strict({ environment: mcpHeaders('https://mcp.example.com', { 'X-Request-Source': 'ci' }) }),
    ],
    [
      "unbrokered 'error': a secret.template MCP header on https://",
      strict({
        environment: defineEnvironment('e', ({ mcp, secret }) => ({
          mcp: {
            docs: mcp.http('https://mcp.example.com', {
              // biome-ignore lint/suspicious/noTemplateCurlyInString: secret.template's syntax
              headers: { Authorization: secret.template('Bearer ${MCP_TOKEN}') },
            }),
          },
        })),
      }),
    ],
    [
      "unbrokered 'error': an http:// MCP server's header secret that sets hosts",
      strict({ sandbox: docker(), environment: hostsHeader('http://mcp.internal/mcp') }),
    ],
    [
      "unbrokered 'error': an https:// MCP server's header secret that sets hosts",
      strict({ sandbox: docker(), environment: hostsHeader('https://mcp.internal/mcp') }),
    ],
    [
      "unbrokered 'error': an http:// MCP server's header secret that sets hosts, from a declaration tree",
      strict({
        sandbox: docker(),
        environment: {
          kind: 'environment',
          name: 'e',
          layers: [
            {
              name: 'e',
              spec: {
                mcp: {
                  docs: {
                    kind: 'mcp',
                    transport: 'sse',
                    url: 'http://mcp.internal/events',
                    headers: {
                      Authorization: { kind: 'secret', from: 'MCP_TOKEN', hosts: ['mcp.internal'] },
                    },
                  },
                },
              },
            },
          ],
        },
      }),
    ],
    ['yaml: empty', yaml('')],
    ['yaml: not YAML', yaml('agents: [a\n')],
    ['yaml: a repeated key', yaml('trials: 1\ntrials: 2\n')],
    ['yaml: a list', yaml('- trials: 1\n')],
    ['yaml: a scalar', yaml('runs\n')],
    ['yaml: an unknown key', yaml('harness: []\n')],
    ['yaml: trials 0', yaml('trials: 0\n')],
    ['yaml: trials null', yaml('trials:\n')],
    ['yaml: trials best of 2', yaml('trials: { bestOf: 2 }\n')],
    ['yaml: trials best of 5', yaml('trials: { bestOf: 5 }\n')],
    ['yaml: trials with a typo', yaml('trials: { bestof: 3 }\n')],
    [
      'yaml: a suite trials best of 1',
      yaml('suites:\n  - { kind: suite, name: pr, trials: { bestOf: 1 } }\n'),
    ],
    ['trials best of 4', options({ trials: { bestOf: 4 } })],
    ['trials best of 1', options({ trials: { bestOf: 1 } })],
    ['trials best of 3.5', options({ trials: { bestOf: 3.5 } })],
    ['trials best of a string', options({ trials: { bestOf: '3' } })],
    ['trials best of with another key', options({ trials: { bestOf: 3, min: 2 } })],
    ['trials a string', options({ trials: 'adaptive' })],
    ['runs, the old name of trials', options({ runs: 4 })],
    ['config runs, the old name of trials', config({ runs: 4 })],
    ['yaml: runs, the old name of trials', yaml('runs: 4\n')],
    ['trials 1.5', options({ trials: 1.5 })],
    ['trials best of 3', options({ trials: { bestOf: 3 } })],
    ['config trials best of 6', config({ trials: { bestOf: 6 } })],
    ['yaml: include null', yaml('include:\n')],
    ['yaml: a typo in history', yaml('history:\n  artifact: all\n')],
    ['yaml: history.dir', yaml('history:\n  dir: runs\n')],
    ['yaml: history.store.dir a number', yaml('history:\n  store: { kind: local, dir: 3 }\n')],
    ['yaml: history.store of an unknown kind', yaml('history:\n  store: { kind: s4 }\n')],
    ['history.store a string', config({ history: { store: 's3://runs' } })],
    ['history.debug on local()', config({ history: { debug: 'requests' } })],
    [
      'history.archive on s3()',
      config({ history: { store: { kind: 's3', bucket: 'runs' }, archive: true } }),
    ],
    [
      'yaml: history.archive on s3()',
      yaml('history:\n  store: { kind: s3, bucket: runs }\n  archive: true\n'),
    ],
    ['yaml: history.archive not true or false', yaml('history:\n  archive: yes please\n')],
    [
      'history.debugArchive on s3()',
      config({ history: { store: { kind: 's3', bucket: 'runs' }, debugArchive: true } }),
    ],
    [
      'yaml: history.debug unknown',
      yaml('history:\n  store: { kind: s3, bucket: runs }\n  debug: some\n'),
    ],
    ['history.store s3 without a bucket', config({ history: { store: { kind: 's3' } } })],
    [
      'history.store s3 with a secret key',
      config({ history: { store: { kind: 's3', bucket: 'runs', secretAccessKey: 'abc' } } }),
    ],
    [
      'yaml: history.store s3 with an access key',
      yaml('history:\n  store: { kind: s3, bucket: runs, accessKeyId: AKIA }\n'),
    ],
    [
      'history.store s3 env holding a value',
      config({
        history: { store: { kind: 's3', bucket: 'runs', env: { accessKeyId: 'AKIA/abc+' } } },
      }),
    ],
    [
      'history.store s3 env with a typo',
      config({ history: { store: { kind: 's3', bucket: 'runs', env: { acessKeyId: 'KEY' } } } }),
    ],
    [
      'history.store s3 endpoint with credentials',
      config({
        history: {
          store: { kind: 's3', bucket: 'runs', endpoint: 'https://key:secret@s3.example.com' },
        },
      }),
    ],
    [
      'history.store s3 endpoint with the bucket in it',
      config({
        history: { store: { kind: 's3', bucket: 'runs', endpoint: 'https://s3.example.com/runs' } },
      }),
    ],
    [
      'history.store s3 endpoint not a URL',
      config({ history: { store: { kind: 's3', bucket: 'runs', endpoint: 's3.example.com' } } }),
    ],
    [
      'history.store s3 prefix with ..',
      config({ history: { store: { kind: 's3', bucket: 'runs', prefix: 'ci/../main' } } }),
    ],
    [
      'history.store an object that is neither local() nor s3()',
      config({
        history: {
          store: {
            name: 'mine',
            listRuns: async () => [],
            readRun: async () => null,
            writeRun: async () => ({ ok: false }),
          },
        },
      }),
    ],
    ['yaml: a typo in debug', yaml('debug:\n  keepRuns: 3\n')],
    ['config: cloud not a boolean', config({ cloud: 'yes' })],
    ['config: exports an unknown format', config({ exports: ['atif', 'csv'] })],
    ['config: exports not a list', config({ exports: 'atif' })],
    ['config: profiles removed', config({ profiles: { pr: { trials: 1 } } })],
    ['config: defaultProfile removed', config({ defaultProfile: 'pr' })],
    ['suite: sandbox refused', () => defineSuite('ci', { sandbox: fakeSandbox() } as never)],
    ['suite: defaults refused', () => defineSuite('ci', { defaults: { trials: 1 } } as never)],
    ['suite: limit refused', () => defineSuite('ci', { limit: { trials: 1 } } as never)],
    ['suite: cloud refused', () => defineSuite('ci', { cloud: true } as never)],
    ['suite: concurrency refused', () => defineSuite('ci', { concurrency: 4 } as never)],
    ['suite: judge refused', () => defineSuite('ci', { judge: { model: 'google/g' } } as never)],
    ['suite: gateway refused', () => defineSuite('ci', { gateway: [{ kind: 'direct' }] } as never)],
    ['yaml: cloud not a boolean', yaml('cloud: "yes"\n')],
    ['yaml: exports an unknown format', yaml('exports: [otel]\n')],
    ['yaml: exports atif', yaml('exports: [atif]\n')],
    ['yaml: defaultProfile removed', yaml('defaultProfile: pr\n')],
    ['yaml: compare', yaml('compare:\n  variants: []\n')],
    ['yaml: questions', yaml('questions:\n  - Q\n')],
    ['yaml: a literal secret', yaml('env:\n  API_KEY: abc\n')],
    [
      'yaml: a secret as data',
      yaml('env:\n  API_KEY:\n    kind: secret\n    hosts: [api.example.com]\n'),
    ],
    [
      'yaml: a secret with a typo',
      yaml('env:\n  API_KEY:\n    kind: secret\n    host: [api.example.com]\n'),
    ],
    ['yaml: a harness without a harness field', yaml('agents:\n  model: composer-2.5\n')],
    [
      'yaml: a harness with a typo',
      yaml('agents:\n  harness: cursor\n  model: composer-2.5\n  modle: x\n'),
    ],
    ['yaml: an empty harness list', yaml('agents: []\n')],
    ['yaml: harnesses', yaml('harnesses: { harness: fake }\n')],
    ['an empty agents list', config({ agents: [] })],
    ['harnesses', config({ harnesses: fakeAgent() })],
    [
      'yaml: a fake judge with a string score',
      yaml('judge:\n  model:\n    kind: fake-judge\n    score: high\n'),
    ],
    ['yaml: a fake judge above 1', yaml('judge:\n  model:\n    kind: fake-judge\n    score: 2\n')],
    ['yaml: a judge model without a provider', yaml('judge:\n  model: jev\n')],
    ['yaml: judge.state', yaml('judge:\n  state:\n    trajectory: true\n')],
    ['yaml: an input on judge', yaml('judge:\n  diff: true\n')],
    [
      'yaml: providerOptions as data',
      yaml(
        'judge:\n  model: google/gemini-3.8-flash\n  providerOptions:\n    google:\n      thinkingConfig: { thinkingBudget: 0 }\n',
      ),
    ],
    ['yaml: environment a name', yaml('environment: base\n')],
    ['yaml: environment without layers', yaml('environment:\n  kind: environment\n  name: base\n')],
    [
      'yaml: environment layer with a typo',
      yaml(
        'environment:\n  kind: environment\n  name: base\n  layers:\n    - name: base\n      spec: { file: {} }\n',
      ),
    ],
    [
      'yaml: environment as data',
      yaml(
        'environment:\n  kind: environment\n  name: base\n  layers:\n    - name: base\n      spec:\n        files: { a.txt: hi }\n        setup: [ls]\n',
      ),
    ],
    [
      'yaml: a suite with an unknown key',
      yaml('suites:\n  - { kind: suite, name: pr, limits: { trials: 1 } }\n'),
    ],
    [
      'yaml: a suite with sandbox',
      yaml('suites:\n  - { kind: suite, name: pr, sandbox: { kind: fake } }\n'),
    ],
    ['yaml: a suite trials 0', yaml('suites:\n  - { kind: suite, name: pr, trials: 0 }\n')],
    ['yaml: a suite null', yaml('suites:\n  - null\n')],
    ['yaml: defaultSuite not in suites', yaml('defaultSuite: pr\n')],
    [
      'yaml: explain fake with a typo',
      yaml('explain:\n  model: { kind: fake-explain, votes: tie }\n'),
    ],
    ['yaml: explain agent', yaml('explain:\n  agent: true\n')],
    [
      'yaml: capture viewport not whole',
      yaml('capture:\n  viewport: { width: 10.5, height: 10 }\n'),
    ],
    ['yaml: a budget with a typo', yaml('budget: { trial: 3 }\n')],
    ['yaml: removed question option', yaml('question: { model: google/g }\n')],
    ['decide: not an object', config({ decide: 'typesafe-ai/jev' })],
    ['decide: a typo', config({ decide: { modle: 'typesafe-ai/jev' } })],
    ['decide: a bare model', config({ decide: { model: 'jev' } })],
    ['decide: a model that is not one', config({ decide: { model: { id: 'jev' } } })],
    ['decide: a bad timeout', config({ decide: { timeout: '30 seconds' } })],
    ['decide: good', config({ decide: { model: 'typesafe-ai/jev', timeout: '30s' } })],
    ['yaml: decide with a typo', yaml('decide: { modle: typesafe-ai/jev }\n')],
    ['yaml: decide with a bare model', yaml('decide: { model: jev }\n')],
    [
      'decide: a model without its key',
      keys({ decide: { model: 'anthropic/claude-haiku-4-5' } }, {}),
    ],
    [
      'decide: a model with a broken key',
      keys({ decide: { model: 'anthropic/claude-haiku-4-5' } }, { ANTHROPIC_API_KEY: 'sk-a\nb' }),
    ],
    [
      'decide: a model with its key',
      keys({ decide: { model: 'anthropic/claude-haiku-4-5' } }, { ANTHROPIC_API_KEY: 'sk-ab' }),
    ],
    [
      'decide: a model no listed gateway serves',
      planned({}, { decide: { model: 'mistral/large' } }),
    ],
    [
      'yaml: good',
      yaml(`include: ['evals/**/*.eval.ts']
agents:
  - { harness: fake, id: a }
  - { harness: cursor, model: composer-2.5 }
sandbox: { kind: fake }
trials: 2
gate: { kind: pass-rate, rate: 0.5 }
timeout: 90s
env:
  TOKEN: { kind: secret, from: HOST_TOKEN, hosts: [api.example.com] }
egress: { allow: [api.example.com] }
judge:
  model: { kind: fake-judge, score: 0.9 }
  maxConcurrent: 2
capture: { viewport: full-page, timeout: 30s }
concurrency: 2
record: manual
history: { store: { kind: local, dir: .history }, artifacts: failures }
budget: { trials: 20, duration: 1h }
defaultSuite: pr
secrets: { unbrokered: error }
debug: { keep: 5, traceBufferMb: 2 }
explain:
  model: { kind: fake-explain, vote: { pick: A, reasoning: shorter } }
  maxInputTokens: 4000
suites:
  - kind: suite
    name: pr
    trials: 1
    compare: false
    agents: [a]
    budget: { trials: 5 }
    tags: ['!slow']
  - kind: suite
    name: nightly
    trials: 3
    gate: { kind: all-pass }
`),
    ],
    [
      'yaml: a relative dockerfile',
      yamlIn('sandbox: { kind: docker, dockerfile: ./Dockerfile }\n'),
    ],
    [
      'yaml: a missing relative dockerfile',
      yamlIn('sandbox: { kind: docker, dockerfile: nope/Dockerfile }\n'),
    ],
    [
      'yaml: a missing dockerfile in an environment layer',
      yamlIn(
        'environment:\n  kind: environment\n  name: base\n  layers:\n    - name: base\n      spec: { sandbox: { kind: docker, dockerfile: nope } }\n',
      ),
    ],
    [
      'yaml: relative host files, rules, skills and a local repository',
      yamlIn(`sandbox: { kind: fake, dir: ./tmp }
environment:
  kind: environment
  name: base
  layers:
    - name: base
      spec:
        workspace: { kind: git, repo: ../app, url: ../app }
        files: { a.txt: { kind: file, path: a.txt }, b.txt: inline }
        rules: { kind: file, path: ./a.txt }
        skills:
          - { kind: skill, source: local, path: ./skills, placement: harness }
          - { kind: skill, source: npm, spec: ./pkg.tgz, path: skills, placement: harness }
`),
    ],
    [
      'yaml: a host file with an empty path',
      yamlIn(
        'environment:\n  kind: environment\n  name: base\n  layers: [{ name: base, spec: { files: { a.txt: { kind: file, path: "" } } } }]\n',
      ),
    ],
    [
      'yaml: a local skill path a number',
      yamlIn(
        'environment:\n  kind: environment\n  name: base\n  layers: [{ name: base, spec: { skills: [{ kind: skill, source: local, path: 3, placement: harness }] } }]\n',
      ),
    ],
    [
      'yaml: a dockerfile that is a directory',
      yamlIn('sandbox: { kind: docker, dockerfile: empty }\n'),
    ],
    [
      'ts: a relative dockerfile as data',
      configIn({ sandbox: { kind: 'docker', dockerfile: './Dockerfile' } }),
    ],
    [
      'ts: a missing relative dockerfile as data',
      configIn({ sandbox: { kind: 'docker', dockerfile: 'nope/Dockerfile' } }),
    ],
    ['ts: a relative fake dir as data', configIn({ sandbox: { kind: 'fake', dir: './tmp' } })],
    [
      'collected: a --trait key no environment defines',
      traitKeys(['stak=next'], ['stack', 'auth']),
    ],
    ['collected: a --trait key with no traits collected', traitKeys(['lang=ts'], [])],
    ['collected: every trait key defined', traitKeys(['lang=ts'], ['os', 'lang'])],
    ['collected: a --trait without =', traitKeys(['lang'], ['lang'])],
    ['collected: a --trait with no key', traitKeys(['=ts'], ['lang'])],
    ['collected: a --trait with an empty value', traitKeys(['lang='], ['lang'])],
    ['bundle resume: no run id', bundleResume('')],
    ['bundle resume: a path for a run id', bundleResume(`../${RESUME.staged}`)],
    ['bundle resume: . for a run id', bundleResume('.')],
    ['bundle resume: .. for a run id', bundleResume('..')],
    ['bundle resume: a backslash in the run id', bundleResume(`x\\${RESUME.staged}`)],
    ['bundle resume: a name that is not a run id', bundleResume('r1')],
    ['bundle resume: no state for the run here', bundleResume(RESUME.absent)],
    ['bundle resume: a run still running here', bundleResume(RESUME.running)],
    ['good: bundle resume with the run staged here', bundleResume(RESUME.staged)],
    ['good: bundle resume with its scratch record here', bundleResume(RESUME.recorded)],
  ],
  gateway: [
    ['ts: an empty list', config({ gateway: [] })],
    ['ts: not a list', config({ gateway: { kind: 'direct' } })],
    ['ts: an unknown kind', config({ gateway: [{ kind: 'vercell' }] })],
    ['ts: a near miss', config({ gateway: [{ kind: 'dirct' }] })],
    ['ts: a duplicate', config({ gateway: [{ kind: 'direct' }, { kind: 'direct' }] })],
    ['ts: direct with a typo', config({ gateway: [{ kind: 'direct', apiKey: 'x' }] })],
    ['ts: good', config({ gateway: [{ kind: 'direct' }] })],
    ['ts: direct placed first', config({ gateway: [{ kind: 'direct' }, { kind: 'vercel' }] })],
    [
      'ts: direct off',
      config({ gateway: [{ kind: 'vercel' }, { kind: 'direct', enabled: false }] }),
    ],
    [
      'ts: direct and direct off',
      config({
        gateway: [{ kind: 'direct' }, { kind: 'vercel' }, { kind: 'direct', enabled: false }],
      }),
    ],
    ['ts: direct off alone', config({ gateway: [{ kind: 'direct', enabled: false }] })],
    ['ts: direct enabled not a boolean', config({ gateway: [{ kind: 'direct', enabled: 'no' }] })],
    ['yaml: direct off', yaml('gateway: [vercel, { direct: { enabled: false } }]\n')],
    ['yaml: an unknown name', yaml('gateway: [vercell]\n')],
    ['yaml: a map with two keys', yaml('gateway: [{ direct: {}, vercel: {} }]\n')],
    ['yaml: direct with options', yaml('gateway: [{ direct: { apiKey: x } }]\n')],
    ['yaml: a number', yaml('gateway: [3]\n')],
    ['yaml: good', yaml('gateway: [direct]\n')],
    ['harness: a pin not a name', any(fakeAgent, { gateway: 'vercell' })],
    ['harness: a pin a number', any(cursor, { model: 'm', gateway: 3 })],
    ['harness: a helper pin', any(fakeAgent, { gateway: { kind: 'direct' } })],
    [
      'harness: a pin to direct off',
      any(cursor, { model: 'm', gateway: { kind: 'direct', enabled: false } }),
    ],
    ['ts: vercel with a typo', config({ gateway: [{ kind: 'vercel', apikey: 'x' }] })],
    ['ts: vercel then direct', config({ gateway: [{ kind: 'vercel' }, { kind: 'direct' }] })],
    ['yaml: vercel with options', yaml('gateway: [{ vercel: { apikey: x } }]\n')],
    ['yaml: vercel then direct', yaml('gateway: [vercel, direct]\n')],
    [
      'route: cursor on vercel falls back to direct',
      route([VERCEL], cursor({ model: 'composer-2.5' })),
    ],
    [
      'route: cursor pinned to direct, direct off',
      route([VERCEL, OFF], cursor({ model: 'composer-2.5', gateway: 'direct' })),
    ],
    [
      'route: cursor on vercel, direct off',
      route([VERCEL, OFF], cursor({ model: 'composer-2.5' })),
    ],
    ['route: antigravity on vercel, direct off', route([VERCEL, OFF], antigravity({ model: 'm' }))],
    ['route: grok build on vercel', route([VERCEL], grokBuild({ model: 'm' }))],
    ['route: opencode on vercel', route([VERCEL], opencode({ model: 'anthropic/m' }))],
    ['route: an fx gateway id on direct alone', route([DIRECT], fx({ model: 'google/m' }))],
    [
      'route: an fx gateway id falls through to vercel',
      route([DIRECT, VERCEL], fx({ model: 'google/m' })),
    ],
    [
      'route: cursor pinned to vercel',
      route([VERCEL, DIRECT], cursor({ model: 'composer-2.5', gateway: 'vercel' })),
    ],
    ['route: a pin not in the list', route([DIRECT], codex({ model: 'm', gateway: 'vercel' }))],
    ['route: codex on vercel', route([VERCEL, DIRECT], codex({ model: 'm' }))],
    ['route: claude code on vercel', route([VERCEL], claudeCode({ model: 'm' }))],
    [
      'route: pi on vercel, direct off',
      route([VERCEL, OFF], pi({ model: 'google/gemini-3.8-flash' })),
    ],
    [
      'route: pi on vercel before direct',
      route([VERCEL, DIRECT], pi({ model: 'google/gemini-3.8-flash' })),
    ],
    [
      'route: opencode with effort on vercel, direct off',
      route([VERCEL, OFF], opencode({ model: 'anthropic/m', effort: 'high' })),
    ],
    [
      'route: goose with effort on vercel, direct off',
      route([VERCEL, OFF], goose({ model: 'google/m', effort: 'high' })),
    ],
    [
      'route: opencode with effort on a gemini model on vercel',
      route([VERCEL], opencode({ model: 'google/gemini-3.8-flash', effort: 'high' })),
    ],
    [
      'route: pi with effort on vercel',
      route([VERCEL], pi({ model: 'google/gemini-3.8-flash', effort: 'low' })),
    ],
    [
      'route: grok build with effort on vercel',
      route([VERCEL], grokBuild({ model: 'm', effort: 'high' })),
    ],
    [
      'route: claude code with effort on vercel',
      route([VERCEL], claudeCode({ model: 'm', effort: 'high' })),
    ],
    [
      'route: opencode with an unknown provider on direct alone',
      route([DIRECT], opencode({ model: 'nope/m' })),
    ],
    [
      'route: opencode with an unknown provider on vercel',
      route([VERCEL], opencode({ model: 'nope/m' })),
    ],
    [
      "route: opencode on a provider whose key variable can't be set",
      route([DIRECT], opencode({ model: '302ai/m' })),
    ],
    [
      'route: goose on a provider reeval has not probed, on direct alone',
      route([DIRECT], goose({ model: 'mistral/devstral-2' })),
    ],
    [
      'route: goose on a provider reeval has not probed, on vercel',
      route([VERCEL], goose({ model: 'mistral/devstral-2' })),
    ],
    [
      'route: pi on a provider its table refuses, on direct alone',
      route([DIRECT], pi({ model: 'amazon-bedrock/anthropic.claude-haiku-4-5' })),
    ],
    ['route: pi on an unknown provider, on direct alone', route([DIRECT], pi({ model: 'nope/m' }))],
    [
      'ts: openrouter with fallbacks',
      config({ gateway: [{ kind: 'openrouter', fallbacks: true }] }),
    ],
    [
      'ts: openrouter fallbacks not a boolean',
      config({ gateway: [{ kind: 'openrouter', fallbacks: 'yes' }] }),
    ],
    ['ts: openrouter with a typo', config({ gateway: [{ kind: 'openrouter', fallback: true }] })],
    [
      'yaml: openrouter with fallbacks',
      yaml('gateway: [{ openrouter: { fallbacks: true } }, direct]\n'),
    ],
    [
      'route: cursor on openrouter, direct off',
      route([OPENROUTER, OFF], cursor({ model: 'composer-2.5' })),
    ],
    [
      'route: antigravity on openrouter, direct off',
      route([OPENROUTER, OFF], antigravity({ model: 'm' })),
    ],
    ['route: fx with effort on direct', route([DIRECT], fx({ model: 'gpt-5.5', effort: 'low' }))],
    [
      'route: opencode with effort in no known field on direct',
      route([DIRECT], opencode({ model: 'cerebras/gpt-oss-120b', effort: 'high' })),
    ],
    [
      'route: opencode with effort on an Anthropic model that takes none, on direct',
      route([DIRECT], opencode({ model: 'anthropic/claude-haiku-4-5', effort: 'high' })),
    ],
    [
      'route: opencode with effort on an OpenAI model that takes none, on direct',
      route([DIRECT], opencode({ model: 'openai/gpt-4.1', effort: 'low' })),
    ],
    [
      'route: opencode with an effort gpt-5-pro refuses, on direct',
      route([DIRECT], opencode({ model: 'openai/gpt-5-pro', effort: 'medium' })),
    ],
    [
      'route: opencode with the one effort gpt-5-pro takes, on direct',
      route([DIRECT], opencode({ model: 'openai/gpt-5-pro', effort: 'high' })),
    ],
    [
      'route: opencode with effort on a Gemini model that takes none, on direct',
      route([DIRECT], opencode({ model: 'google/gemini-2.5-flash', effort: 'low' })),
    ],
    [
      'route: opencode with effort on a Gemini model that takes none, on vercel',
      route([VERCEL, OFF], opencode({ model: 'google/gemini-2.5-flash', effort: 'low' })),
    ],
    [
      'route: opencode with effort on a Gemini model that takes none, on vertex',
      route([VERTEX, OFF], opencode({ model: 'google/gemini-2.5-flash', effort: 'low' })),
    ],
    [
      'route: opencode with effort on Gemini 2.5, which openrouter maps',
      route([OPENROUTER, OFF], opencode({ model: 'google/gemini-2.5-flash', effort: 'low' })),
    ],
    [
      'route: opencode with a claude model on vertex, direct off',
      route([VERTEX, OFF], opencode({ model: 'anthropic/claude-haiku-4-5' })),
    ],
    [
      'route: fx with effort on vercel',
      route([VERCEL], fx({ model: 'google/gemini-3.8-flash', effort: 'low' })),
    ],
    [
      'route: fx with effort on vertex',
      route([VERTEX], fx({ model: 'google/gemini-3.8-flash', effort: 'low' })),
    ],
    [
      'route: fx with a claude model on vertex, direct off',
      route([VERTEX, OFF], fx({ model: 'anthropic/claude-haiku-4-5' })),
    ],
    [
      'route: fx with a claude model falls through vertex to vercel',
      route([VERTEX, VERCEL], fx({ model: 'anthropic/claude-haiku-4-5' })),
    ],
    [
      'route: fx with a bare openai id on vertex, direct off',
      route([VERTEX, OFF], fx({ model: 'gpt-5.5' })),
    ],
    [
      'route: fx with a bare openai id falls through vertex to direct',
      route([VERTEX], fx({ model: 'gpt-5.5' })),
    ],
    ['route: fx on openrouter, direct off', route([OPENROUTER, OFF], fx({ model: 'gpt-5.5' }))],
    [
      'route: fx with effort on openrouter',
      route([OPENROUTER], fx({ model: 'gpt-5.5', effort: 'low' })),
    ],
    [
      'route: pi with effort on a gemini model on openrouter',
      route([OPENROUTER], pi({ model: 'google/gemini-3.8-flash', effort: 'low' })),
    ],
    ['route: claude code on openrouter', route([OPENROUTER], claudeCode({ model: 'm' }))],
    ['route: opencode on openrouter', route([OPENROUTER], opencode({ model: 'anthropic/m' }))],
    [
      'route: codex with effort on openrouter',
      route([OPENROUTER], codex({ model: 'm', effort: 'high' })),
    ],
    [
      'route: claude code with effort on openrouter, direct off',
      route([OPENROUTER, OFF], claudeCode({ model: 'm', effort: 'high' })),
    ],
    [
      'route: goose with effort on a gemini model on openrouter',
      route([OPENROUTER, DIRECT], goose({ model: 'google/gemini-3.8-flash', effort: 'high' })),
    ],
    [
      'route: goose with effort on another model falls through to direct',
      route([OPENROUTER, DIRECT], goose({ model: 'xai/grok-4.6', effort: 'high' })),
    ],
    [
      'route: opencode with effort on another model on openrouter, direct off',
      route([OPENROUTER, OFF], opencode({ model: 'anthropic/m', effort: 'high' })),
    ],
    [
      'route: grok build with effort on openrouter',
      route([OPENROUTER], grokBuild({ model: 'm', effort: 'high' })),
    ],
    ['oidc: expired', oidc({ VERCEL_OIDC_TOKEN: jwt(Date.parse('2026-01-01T00:00:00Z')) })],
    ['oidc: live', oidc({ VERCEL_OIDC_TOKEN: jwt(Date.parse('2026-01-01T13:00:00Z')) })],
    [
      'oidc: expired but a key is set',
      oidc({ AI_GATEWAY_API_KEY: 'k', VERCEL_OIDC_TOKEN: jwt(Date.parse('2026-01-01T00:00:00Z')) }),
    ],
    ['oidc: not a JWT', oidc({ VERCEL_OIDC_TOKEN: 'opaque' })],
    ['judge: a pin not a name', config({ judge: { model: 'anthropic/m', gateway: 'vercell' } })],
    [
      'judge: a helper pin',
      config({ judge: { model: 'anthropic/m', gateway: { kind: 'vercel' } }, gateway: [VERCEL] }),
    ],
    ['judge: an eval pin not a name', options({ judge: { gateway: 3 } })],
    ['model: openai on vertex falls back to direct', model('openai/m', undefined, [VERTEX])],
    ['model: pinned to direct, direct off', model('anthropic/m', 'direct', [VERCEL, OFF])],
    [
      'judge: a pin to direct off',
      () =>
        resolveModelGateway('anthropic/m', OFF, { gateways: listed([VERCEL]) }, 'the judge model'),
    ],
    ['model: mistral on direct alone', model('mistral/large', undefined, [DIRECT])],
    ['model: mistral on vercel then direct', model('mistral/large', undefined, [VERCEL, DIRECT])],
    ['model: pinned to vercel, not listed', model('anthropic/m', 'vercel', [DIRECT])],
    ['model: mistral pinned to direct', model('mistral/large', 'direct', [VERCEL, DIRECT])],
    [
      'ts: vertex with settings',
      config({
        gateway: [
          {
            kind: 'vertex',
            project: 'p',
            location: 'us-east5',
            regions: { anthropic: 'us-east5' },
          },
        ],
      }),
    ],
    ['ts: vertex with a typo', config({ gateway: [{ kind: 'vertex', projet: 'p' }] })],
    [
      'ts: vertex with an unknown publisher',
      config({ gateway: [{ kind: 'vertex', regions: { openai: 'us-east5' } }] }),
    ],
    [
      'ts: vertex with a region not one',
      config({ gateway: [{ kind: 'vertex', location: 'US East' }] }),
    ],
    [
      'yaml: vertex with settings',
      yaml('gateway: [{ vertex: { project: p, regions: { anthropic: us-east5 } } }, direct]\n'),
    ],
    ['route: codex on vertex, direct off', route([VERTEX, OFF], codex({ model: 'm' }))],
    [
      'route: cursor on vertex, direct off',
      route([VERTEX, OFF], cursor({ model: 'composer-2.5' })),
    ],
    ['route: claude code on vertex, direct off', route([VERTEX, OFF], claudeCode({ model: 'm' }))],
    [
      'route: goose on vertex, direct off',
      route([VERTEX, OFF], goose({ model: 'google/gemini-3.8-flash' })),
    ],
    ['route: grok build on vertex, direct off', route([VERTEX, OFF], grokBuild({ model: 'm' }))],
    ['vertex: no project', vertexEntry({}, {})],
    [
      'vertex: the project from GOOGLE_CLOUD_PROJECT',
      vertexEntry({}, { GOOGLE_CLOUD_PROJECT: 'p' }),
    ],
    [
      'route: claude code on vertex then direct',
      route([VERTEX, DIRECT], claudeCode({ model: 'm' })),
    ],
    [
      "route: claude code with effort on a model its catalog doesn't list, on vertex, direct off",
      route([VERTEX, OFF], claudeCode({ model: 'claude-haiku-5-5', effort: 'low' })),
    ],
    [
      "route: claude code with effort on a model its catalog doesn't list falls through vertex",
      route([VERTEX, DIRECT], claudeCode({ model: 'claude-haiku-5-5', effort: 'low' })),
    ],
    [
      'route: claude code with effort on a model its catalog lists, on vertex',
      route([VERTEX, OFF], claudeCode({ model: 'claude-sonnet-5-5', effort: 'low' })),
    ],
    [
      'route: claude code with effort on an alias its catalog resolves to one it lists, on vertex',
      route([VERTEX, OFF], claudeCode({ model: 'opus', effort: 'low' })),
    ],
    [
      'route: claude code with the sonnet alias on vertex, direct off',
      route([VERTEX, OFF], claudeCode({ model: 'sonnet' })),
    ],
    [
      'route: claude code with the sonnet alias falls through vertex',
      route([VERTEX, DIRECT], claudeCode({ model: 'sonnet' })),
    ],
    [
      'route: claude code with the opusplan alias on vertex, direct off',
      route([VERTEX, OFF], claudeCode({ model: 'opusplan' })),
    ],
    ['model: anthropic on vertex, direct off', model('anthropic/m', undefined, [VERTEX, OFF])],
    ['model: google on vertex, direct off', model('google/m', undefined, [VERTEX, OFF])],
    ['model: openai on vertex, direct off', model('openai/m', undefined, [VERTEX, OFF])],
  ],
  declaration: [
    [
      'gate anyPass(): accepted with cases and a compare',
      gated(anyPass(), {
        cases: [{ key: 'a' }, { key: 'b' }],
        compare: { baseline: plainEnv, variants: [skillEnv] },
      }),
    ],
    ['gate minLift() without compare', gated(minLift(0.2), {})],
    [
      'gate [passRate(0.5), minLift(0.2)] with compare: accepted',
      gated([passRate(0.5), minLift(0.2)], {
        compare: { baseline: plainEnv, variants: [skillEnv] },
      }),
    ],
    ['gate anyPass() with best-of trials: accepted', gated(anyPass(), { trials: { bestOf: 3 } })],
    ['cases: not a list', withCases({ cases: 'abc' })],
    ['cases: an empty list', withCases({ cases: [] })],
    ['cases: a string case', withCases({ cases: ['a'] })],
    ['cases: a number case', withCases({ cases: [1] })],
    ['cases: a list case', withCases({ cases: [['a']] })],
    ['cases: a case with no key', withCases({ cases: [{ id: 'a' }] })],
    ['cases: a key that is not a string', withCases({ cases: [{ key: 1 }] })],
    ['cases: caseKey is not an option', withCases({ cases: [{ key: 'a' }], caseKey: () => 'b' })],
    ['cases: a key with a hash', withCases({ cases: [{ key: 'a#b' }] })],
    ['cases: a key with a slash is accepted', withCases({ cases: [{ key: 'email/password' }] })],
    ['cases: a key that is too long', withCases({ cases: [{ key: 'x'.repeat(81) }] })],
    ['cases: an empty key', withCases({ cases: [{ key: '' }] })],
    ['cases: a key with surrounding whitespace', withCases({ cases: [{ key: ' a ' }] })],
    ['cases: two cases with one key', withCases({ cases: [{ key: 'a' }, { key: 'a', n: 2 }] })],
    [
      'cases: with best-of trials',
      withCases({ cases: [{ key: 'a' }, { key: 'b' }], trials: { bestOf: 3 } }),
    ],
    ['where: without cases', withCases({ where: () => true })],
    ['where: not a function', withCases({ cases: [{ key: 'a' }], where: true })],
    [
      'where: reads a trait no environment defines',
      withCases({
        cases: [{ key: 'a' }],
        environment: [nextEnv],
        where: ({ environment }: Pair) => environment.traits.stak === 'next',
      }),
    ],
    [
      'where: returns a string',
      withCases({ cases: [{ key: 'q001' }], environment: [nextEnv], where: () => 'yes' }),
    ],
    [
      'where: throws',
      withCases({
        cases: [{ key: 'q001' }],
        environment: [nextEnv],
        where: () => {
          throw new Error('no such stack')
        },
      }),
    ],
    [
      'where: leaves a cell with no cases',
      withCases({
        cases: [{ key: 'a' }, { key: 'b' }],
        environment: [nextEnv, viteEnv],
        where: ({ environment }: Pair) => environment.traits.stack === 'next',
      }),
    ],
    [
      'where: excludes every pair',
      withCases({
        cases: [{ key: 'a' }, { key: 'b' }],
        environment: [nextEnv, viteEnv],
        where: () => false,
      }),
    ],
    [
      'where: accepted, a harness read',
      withCases({
        cases: [{ key: 'a' }, { key: 'b' }],
        environment: [nextEnv],
        where: ({ case: c, harness }: Pair) => c.key === 'a' || harness === 'fake',
      }),
    ],
    [
      'cases: keys accepted',
      withCases({ cases: [{ key: 's' }, { key: '2', n: 2 }, { key: 'a/b' }] }),
    ],
    ['load: no default export', loads(() => ({ named: defineEval({ task: async () => {} }) }))],
    [
      'load: a default export that is not a defineEval result',
      loads(() => ({ default: { task: async () => {} } })),
    ],
    [
      'load: defineEval called twice',
      loads(() => {
        defineEval({ task: async () => {} })
        return { default: defineEval({ task: async () => {} }) }
      }),
    ],
    ['load: defineEval given a list', loads(() => ({ default: defineEval([] as never) }))],
    ['load: an id with a hash', defines({ task: async () => {} }, 'evals/a#b.eval.ts')],
    ['load: an id with a space', defines({ task: async () => {} }, 'evals/a b.eval.ts')],
    ['load: an id with a tab', defines({ task: async () => {} }, 'evals/sub/a\tb.eval.ts')],
    ['load: a nested id is accepted', defines({ task: async () => {} }, 'evals/sub/dir/a.eval.ts')],
    ['load: no task', defines({ trials: 2 })],
    ['load: a task that is not a function', defines({ task: 'greet' })],
    ['load: environments', defines({ environments: plainEnv, task: async () => {} })],
    ['load: environment is accepted', defines({ environment: plainEnv, task: async () => {} })],
    ['skip: a number', defines({ skip: 1, task: async () => {} })],
    ['skip: an empty reason', defines({ skip: '', task: async () => {} })],
    ['skip: true is accepted', defines({ skip: true, task: async () => {} })],
    ['skip: a reason is accepted', defines({ skip: 'flaky on CI', task: async () => {} })],
    ['graders: not a list', defines({ graders: passes, task: async () => {} })],
    ['graders: not a grader', defines({ graders: [passes, 'lint'], task: async () => {} })],
    ['graders: two named alike', defines({ graders: [passes, [passes]], task: async () => {} })],
    ['graders: a list is accepted', defines({ graders: [passes, [also]], task: async () => {} })],
    ['builtin: no main argument', () => calledTool(undefined as never)],
    ['builtin: an unknown option', () => usedSkill('foo', { wieght: 2 } as never)],
    ['builtin: a name that is not one', () => inDiff('src/**', { name: 'in diff' })],
    ['builtin: a score that is not a function', () => turns({ score: 1 as never })],
    ['builtin: required with no pass', () => turns({ required: true })],
    ['builtin: a limit it has none of', () => withinLimits({ usd: 1 } as never)],
    ['builtin: no limit', () => withinLimits({})],
    ['builtin: a status out of range', () => pageStatus('home', 700 as never)],
    ['builtin: a predicate and options alone', () => observed('ok', {}, {} as never)],
    [
      'builtin: two of a kind in one eval',
      defines({ graders: [usedSkill('foo'), usedSkill('foo')], task: async () => {} }),
    ],
    [
      'builtin: two of a kind told apart by name',
      defines({
        graders: [usedSkill('foo'), usedSkill('foo', { name: 'foo-again' })],
        task: async () => {},
      }),
    ],
    [
      'graders: env on a provider',
      definesOn(
        { config: resolveConfig({ agents: fakeAgent(), provider: boat() }, DIR) },
        { graders: [inDocker], task: async () => {} },
      ),
    ],
    [
      'graders: env on a cloud run',
      definesOn({ placement: 'cloud' }, { graders: [inDocker], task: async () => {} }),
    ],
    [
      'graders: env on this machine is accepted',
      defines({ graders: [inDocker], task: async () => {} }),
    ],
    [
      'graders: a judge grader with no model',
      defines({ graders: [judge('Q?', { inputs: { diff: true } })], task: async () => {} }),
    ],
    [
      "graders: a judge grader is accepted on the eval's judge model",
      defines({
        graders: [judge('Q?', { inputs: { diff: true } })],
        judge: { model: 'google/g' },
        task: async () => {},
      }),
    ],
    ['agents: an empty list', defines({ agents: [], task: async () => {} })],
    ['agents: harnesses', defines({ harnesses: fakeAgent(), task: async () => {} })],
    [
      'load: two ids equal ignoring case',
      cliRefuses({ 'evals/Foo.eval.ts': '', 'evals/foo.eval.ts': '' }),
      CASE_INSENSITIVE ? 'this file system ignores case' : undefined,
    ],
    ['not a list', tree({ type: 'eval' })],
    ['a node that is not one', tree(['e'])],
    ['an unknown node type', tree([evalNode({ type: 'test' })])],
    ['a node without a type', tree([{ name: 'e' }])],
    ['an eval without a body', tree([{ type: 'eval', name: 'e', mode: 'run', options: {} }])],
    [
      'an eval without its source',
      tree([{ type: 'eval', name: 'e', mode: 'run', options: {}, body: 'b1' }]),
    ],
    ['an eval whose body hash is not sha256', tree([evalNode({ source: { body: 'abc' } })])],
    [
      'an eval whose source has an unknown key',
      tree([evalNode({ source: { body: '0'.repeat(64), file: '0'.repeat(64) } })]),
    ],
    ['an eval with a bad mode', tree([evalNode({ mode: 'focus' })])],
    ['an eval with an unknown key', tree([evalNode({ timeout: '1m' })])],
    ['an eval whose options are a list', tree([evalNode({ options: [] })])],
    ['an eval whose name is a number', tree([evalNode({ name: 3 })])],
    ['a family without its cases', tree([evalNode({ family: { name: 'e', case: 0 } })])],
    [
      'a family with a fractional case',
      tree([evalNode({ family: { name: 'e', case: 0.5, cases: 2 } })]),
    ],
    [
      'a nested eval with a typo',
      tree([
        {
          type: 'group',
          name: 'g',
          mode: 'run',
          options: {},
          children: [evalNode(), evalNode({ bdy: 'b2' })],
        },
      ]),
    ],
    ['a group without children', tree([{ type: 'group', name: 'g', mode: 'run', options: {} }])],
    ['a todo with options', tree([{ type: 'todo', name: 't', options: {} }])],
    [
      'good',
      tree([
        { type: 'group', name: 'g', mode: 'skip', options: { trials: 2 }, children: [evalNode()] },
        evalNode({ family: { name: 'case %#', case: 1, cases: 2 } }),
        { type: 'todo', name: 'later' },
      ]),
    ],
  ],
  service: [
    ['define: a name with capitals', any(defineService, 'Payments', { image: 'x', port: 80 })],
    ['define: a name with a dot', any(defineService, 'pay.ments', { image: 'x', port: 80 })],
    ['define: a name ending in a dash', any(defineService, 'pay-', { image: 'x', port: 80 })],
    ['define: a name of 64', any(defineService, 'a'.repeat(64), { image: 'x', port: 80 })],
    ['define: not an object', any(defineService, 'pay', 'x')],
    ['define: neither image nor dockerfile', any(defineService, 'pay', { port: 80 })],
    [
      'define: image and dockerfile',
      any(defineService, 'pay', { image: 'x', dockerfile: join(DIR, 'Dockerfile'), port: 80 }),
    ],
    [
      'define: context beside image',
      any(defineService, 'pay', { image: 'x', context: '.', port: 80 }),
    ],
    ['define: no port', any(defineService, 'pay', { image: 'x' })],
    ['define: port 0', any(defineService, 'pay', { image: 'x', port: 0 })],
    ['define: port 70000', any(defineService, 'pay', { image: 'x', port: 70_000 })],
    ['define: an unknown field', any(defineService, 'pay', { image: 'x', port: 80, lazy: true })],
    ['define: ports for port', any(defineService, 'pay', { image: 'x', ports: [80] })],
    ['define: img for image', any(defineService, 'pay', { img: 'x', port: 80 })],
    ['define: a fractional port', any(defineService, 'pay', { image: 'x', port: 80.5 })],
    [
      'define: ready path without a slash',
      any(defineService, 'pay', { image: 'x', port: 80, ready: { path: 'health' } }),
    ],
    [
      'define: ready timeout soon',
      any(defineService, 'pay', { image: 'x', port: 80, ready: { timeout: 'soon' } }),
    ],
    [
      'define: a missing dockerfile',
      any(defineService, 'pay', { dockerfile: join(DIR, 'nope/Dockerfile'), port: 80 }),
    ],
    ['good: define from an image', any(defineService, 'pay', { image: 'x', port: 80 })],
    [
      'good: define from a dockerfile',
      any(defineService, 'pay', { dockerfile: join(DIR, 'Dockerfile'), port: 80 }),
    ],
    ['options: services not a list', options({ services: { image: 'x' } })],
    ['options: services of a plain object', options({ services: [{ image: 'x', port: 80 }] })],
    [
      'options: a service whose url names another',
      options({
        services: [
          {
            ...defineService('pay', { image: 'x', port: 80 }),
            url: { kind: 'service-url', service: 'db' },
          },
        ],
      }),
    ],
    [
      'options: two services named the same',
      planned({
        services: [
          defineService('pay', { image: 'x', port: 80 }),
          defineService('pay', { image: 'y', port: 80 }),
        ],
      }),
    ],
    ['good: options: the same service twice', planned({ services: [SERVICE, SERVICE] })],
    ['good: plan beside the fake sandbox', planned({ services: [SERVICE] })],
    ['good: plan beside docker()', planned({ services: [SERVICE] }, { sandbox: docker() })],
    [
      'plan: beside tart()',
      planned({ services: [SERVICE] }, { sandbox: tart({ image: SEQUOIA }), egress: 'allow-all' }),
    ],
    [
      'plan: beside a docker() placed on boat()',
      planned(
        { services: [SERVICE] },
        { sandbox: docker(), egress: 'allow-all', provider: boat() },
      ),
    ],
    [
      'plan: beside a docker() placed on daytona()',
      planned(
        { services: [SERVICE] },
        { sandbox: docker(), egress: 'allow-all', provider: daytona() },
      ),
    ],
    ['plan: on a cloud run', plannedOnCloud({ services: [SERVICE] })],
    [
      "plan: an environment env reads an undeclared service's url",
      planned({ environment: defineEnvironment('e', { env: { PAYMENTS_URL: SERVICE.url } }) }),
    ],
    [
      "plan: the eval's env reads an undeclared service's url",
      planned({ env: { PAYMENTS_URL: SERVICE.url } }),
    ],
    [
      "plan: an MCP server's env reads an undeclared service's url",
      planned({
        environment: defineEnvironment('e', ({ mcp }) => ({
          mcp: { pay: mcp.stdio('pay-mcp', [], { env: { API: SERVICE.url } }) },
        })),
      }),
    ],
    [
      "good: plan: an environment env reads a declared service's url",
      planned({
        services: [SERVICE],
        environment: defineEnvironment('e', { env: { PAYMENTS_URL: SERVICE.url } }),
      }),
    ],
    [
      'env: a service url with a stray field',
      env({ env: { PAYMENTS_URL: { kind: 'service-url', service: 'payments', port: 1 } } }),
    ],
    [
      'preflight: beside the fake sandbox with Docker down',
      refuse(servicesNeedDockerMessage(SERVICE_USE, dockerProblem('down', 'linux') ?? '')),
    ],
    [
      'preflight: on a Docker Engine without the DNS fix',
      refuse(servicesDockerTooOldMessage(SERVICE_USE, '24.0.7')),
    ],
  ],
  lifecycle: [
    ['start without its trial', start({ trial: undefined })],
    ['start with run 0', start({ trial: { id: 'a1b2', cell, n: 0 } })],
    ['start with a cell typo', start({ trial: { id: 'a', cell: { ...cell, rol: 'x' }, n: 1 } })],
    [
      'start with an unknown role',
      start({ trial: { id: 'a', cell: { ...cell, role: 'environment' }, n: 1 } }),
    ],
    ['start with an empty body', start({ body: '' })],
    [
      'abort with an unknown reason',
      lifecycle(trialAbortProblem, { type: 'abort', reason: 'oom', message: 'x' }),
    ],
    ['abort without a message', lifecycle(trialAbortProblem, { type: 'abort', reason: 'timeout' })],
    ['done with a string error', lifecycle(trialDoneProblem, { type: 'done', error: 'boom' })],
    [
      'done with an error without a message',
      lifecycle(trialDoneProblem, { type: 'done', error: { name: 'Error' } }),
    ],
    [
      'done with a typo',
      lifecycle(trialDoneProblem, { type: 'done', eror: { name: 'E', message: 'm' } }),
    ],
    ['good: start', start()],
    [
      'good: start for a variant',
      start({
        trial: { id: 'a', cell: { ...cell, role: 'variant', variant: 'with-skill' }, n: 2 },
      }),
    ],
    [
      'good: abort',
      lifecycle(trialAbortProblem, {
        type: 'abort',
        reason: 'timeout',
        message: 'Eval timed out after 600s',
      }),
    ],
    ['good: done', lifecycle(trialDoneProblem, { type: 'done' })],
    [
      'good: done with an error',
      lifecycle(trialDoneProblem, {
        type: 'done',
        error: { name: 'AssertionError', message: 'expected 1 to be 2', stack: 'at …' },
      }),
    ],
  ],
  protocol: [
    ['an empty id', request({ op: 'send', prompt: 'hi' }, '')],
    ['an unknown op', request({ op: 'teleport', to: 'mars' })],
    ['decide without questions', request({ op: 'decide', state: 'the app' })],
    [
      'decide with a bare model',
      request({ op: 'decide', model: 'jev', state: 'x', questions: {} }),
    ],
    [
      'decide with an unknown state part',
      request({ op: 'decide', state: [{ type: 'image', url: 'x' }], questions: { q: {} } }),
    ],
    [
      'decide state inputs with a typo',
      request({ op: 'decide', state: [{ type: 'inputs', dif: true }], questions: { q: {} } }),
    ],
    [
      'decide: good',
      request({
        op: 'decide',
        state: [
          { type: 'inputs', diff: true, on: { turn: 0 } },
          { type: 'capture', name: 'home' },
        ],
        questions: { done: { type: 'boolean', instructions: 'Done?' } },
      }),
    ],
    ['send without a prompt', request({ op: 'send' })],
    ['exec with a typo', request({ op: 'exec', cmd: 'ls' })],
    ['exec with an empty command', request({ op: 'exec', command: '' })],
    ['exec with negative retries', request({ op: 'exec', command: 'npm test', retries: -1 })],
    ['exec with fractional retries', request({ op: 'exec', command: 'npm test', retries: 1.5 })],
    ['exec with retries as a string', request({ op: 'exec', command: 'npm test', retries: '2' })],
    ['exec with a negative interval', request({ op: 'exec', command: 'npm test', interval: -5 })],
    [
      'exec with retries in the background',
      request({ op: 'exec', command: 'npm start', background: true, retries: 2 }),
    ],
    [
      'exec with an interval in the background',
      request({ op: 'exec', command: 'npm start', background: true, interval: 100 }),
    ],
    [
      'good: exec with retries and an interval',
      request({ op: 'exec', command: 'npm test', retries: 2, interval: 0 }),
    ],
    ['c.exec with negative retries', execOptions({ retries: -1 })],
    ['c.exec with fractional retries', execOptions({ retries: 0.5 })],
    ['c.exec with infinite retries', execOptions({ retries: Number.POSITIVE_INFINITY })],
    ['c.exec with an interval as a duration string', execOptions({ interval: '1s' })],
    ['c.exec with an interval over 596h', execOptions({ retries: 1, interval: 2 ** 31 })],
    ['c.exec with a retry typo', execOptions({ retry: 2 })],
    ['c.exec with retries in the background', execOptions({ background: true, retries: 1 })],
    ['c.exec with a label in the background', execOptions({ background: true, label: 'server' })],
    ['c.exec with an empty label', execOptions({ label: '' })],
    [
      'exec with a label in the background',
      request({ op: 'exec', command: 'npm start', background: true, label: 'server' }),
    ],
    ['good: c.exec with a label', execOptions({ label: 'tests', retries: 1 })],
    ['good: c.exec with retries', execOptions({ retries: 3, interval: 250 })],
    ['good: c.exec in the background', execOptions({ background: true })],
    ['c.exec with an env name that is not a variable', execOptions({ env: { 'NODE-ENV': 'x' } })],
    ['c.exec with an env value that is not a string', execOptions({ env: { PORT: 3000 } })],
    ['c.exec with an env value holding a NUL', execOptions({ env: { A: 'a\0b' } })],
    ['c.exec with env as a string', execOptions({ env: 'CI=1' })],
    ['good: c.exec with env', execOptions({ env: { CI: '1' }, retries: 1 })],
    ['good: c.exec in the background with env', execOptions({ background: true, env: { A: '' } })],
    [
      'exec request with an env name that is not a variable',
      request({ op: 'exec', command: 'npm test', env: { '1A': 'x' } }),
    ],
    [
      'good: exec request with env',
      request({ op: 'exec', command: 'npm test', background: true, env: { CI: '1' } }),
    ],
    ['readFile with a number', request({ op: 'readFile', path: 3 })],
    [
      'writeFile with a bad encoding',
      request({ op: 'writeFile', path: 'a', contents: 'YQ==', encoding: 'hex' }),
    ],
    [
      'exec in the background with a string',
      request({ op: 'exec', command: 'ls', background: 'yes' }),
    ],
    ['serve on port 0', request({ op: 'serve', command: 'npm start', port: 0 })],
    ['serve on a port above 65535', request({ op: 'serve', command: 'npm start', port: 70000 })],
    ['kill without a handle', request({ op: 'kill' })],
    ['capture without a target', request({ op: 'capture' })],
    ['capture on a host', request({ op: 'capture', target: { host: 'localhost' } })],
    [
      'capture with a viewport typo',
      request({ op: 'capture', target: { port: 3000 }, options: { viewport: 'fullpage' } }),
    ],
    [
      'capture with a negative wait',
      request({ op: 'capture', target: { port: 3000 }, options: { wait: { ms: -1 } } }),
    ],
    [
      'capture with a name starting with an underscore',
      request({ op: 'capture', target: { port: 3000 }, options: { name: '_home' } }),
    ],
    [
      'capture with a name starting with a hyphen',
      request({ op: 'capture', target: { port: 3000 }, options: { name: '-home' } }),
    ],
    [
      'capture with a name of 101 characters',
      request({ op: 'capture', target: { port: 3000 }, options: { name: 'a'.repeat(101) } }),
    ],
    [
      'capture with an upper-case name',
      request({ op: 'capture', target: { port: 3000 }, options: { name: 'Home' } }),
    ],
    [
      'good: capture with a name of 100 characters',
      request({ op: 'capture', target: { port: 3000 }, options: { name: 'a'.repeat(100) } }),
    ],
    [
      'capture with a wait over 596h',
      request({ op: 'capture', target: { port: 3000 }, options: { wait: { ms: 2 ** 31 } } }),
    ],
    [
      'capture with a timeout over 596h',
      request({ op: 'capture', target: { port: 3000 }, options: { timeout: '1000h' } }),
    ],
    ['good: send', request({ op: 'send', prompt: 'Write greet.js.' })],
    ['good: exec', request({ op: 'exec', command: 'node greet.js' })],
    [
      'good: exec in the background',
      request({ op: 'exec', command: 'npm run watch', background: true }),
    ],
    ['good: serve', request({ op: 'serve', command: 'npm start', port: 3000 })],
    ['good: serve on any port', request({ op: 'serve', command: 'npx serve -l $PORT' })],
    ['good: kill', request({ op: 'kill', handle: 'h1' })],
    ['good: capture on a port', request({ op: 'capture', target: { port: 3000 } })],
    [
      'good: capture on a serve handle',
      request({
        op: 'capture',
        target: { handle: 'h1' },
        options: {
          name: 'about',
          path: '/about',
          viewport: 'full-page',
          timeout: '30s',
          wait: 'idle',
          instructions: ['Open the menu', { wait: { ms: 500 } }, 'Click About'],
          model: 'google/gemini-3.8-flash',
        },
      }),
    ],
    ['good: readFile', request({ op: 'readFile', path: '~/notes.md' })],
    [
      'good: writeFile',
      request({ op: 'writeFile', path: 'a.bin', contents: 'AAE=', encoding: 'base64' }),
    ],
  ],
}
