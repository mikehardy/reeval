// The `examples/with-*` projects and what each must plan and do, for the example-*.test.ts files.
// node --test shards by file, and every example plans under a dozen profiles, so those files each
// take a quarter of the table.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { mkdir, symlink } from 'node:fs/promises'
import { availableParallelism } from 'node:os'
import { isAbsolute, join, relative } from 'node:path'
import { test } from 'node:test'
import { DEFAULT_IMAGE } from '@reeval/sandbox-docker'
import { pkgRoot, readRun, runCli, tempDir } from '../helpers.ts'

export const examples = join(pkgRoot, '../../examples')

/** The harness each of `examples/profiles.ts`' profiles plans every cell on, in Docker. */
export const SHARED: Record<string, string> = {
  'claude-code': 'claude-code:claude-sonnet-5',
  cursor: 'cursor:composer-2.5',
  codex: 'codex:gpt-5.6-luna',
  opencode: 'opencode:gemini-3.8-flash',
  goose: 'goose:gemini-3.8-flash',
  pi: 'pi:gemini-3.8-flash',
  antigravity: 'antigravity:gemini-3.8-flash-medium',
  fx: 'fx:claude-sonnet-5',
  'grok-build': 'grok-build:grok-4.6',
}

/** The harnesses and sandboxes a plan's cells use, each sorted and without repeats. */
export type Plan = { harness: string[]; sandbox: string[] }

export type Example = {
  /**
   * Each cell's trial outcomes once it has run on the fake agent, sorted (an install layer's
   * cell as `docker+<install>`); or, for an example that is only planned, what running it needs
   * (a key, Docker with a key or the network, Podman, Chrome).
   */
  run: Record<string, string[]> | { needs: string }
  /**
   * Running it needs Docker and reeval's image, so its run is its own test, which skips without
   * them (fails under `REEVAL_TEST_REQUIRE_DOCKER=1`) and which CI's Docker tier runs.
   */
  docker?: true
  /** What it plans with no profile; default the fake agent in the fake sandbox. */
  plain?: Plan
  /**
   * What it plans under each shared profile, from the profile's harness; default every cell on
   * that harness in Docker.
   */
  shared?: (harness: string) => Plan
  /** What it plans under each of its own REEVAL_AGENT presets. */
  agents?: Record<string, Plan>
  /** What it plans under each of its own suites (`--suite <name>`). */
  suites?: Record<string, Plan>
  /** `reeval run`'s exit code on the fake agent; default 0. */
  exit?: number
  /** Host variables its plans and run need, such as `vertex()`'s project. */
  env?: Record<string, string>
  /** Its eval files, when it has more than one; default `<name>.eval.ts`. */
  files?: string[]
  /** Per-suite eval files, when suite filters change the set; default `files`. */
  filesBySuite?: Record<string, string[]>
  /**
   * The fake agent flakes at random, so only each cell's trial count holds, every outcome is a
   * pass or a fail, and the run may exit 0 or 1.
   */
  flaky?: true
}

const fakePlan: Plan = { harness: ['fake'], sandbox: ['fake'] }
const inDocker = (harness: string): Plan => ({ harness: [harness], sandbox: ['docker'] })

const fakeInDocker = inDocker('fake')
const pass = (n: number) => Array<string>(n).fill('pass')
const fail = (n: number) => Array<string>(n).fill('fail')
/** An example whose environment names its own sandbox, which a profile's default doesn't replace. */
const ownSandbox = (sandbox: string): Partial<Example> => ({
  plain: { harness: ['fake'], sandbox: [sandbox] },
  shared: (h) => ({ harness: [h], sandbox: [sandbox] }),
})

export const EXAMPLES: Record<string, Example> = {
  // Writing evals
  'with-checks': { run: { 'fake/math/fake': pass(1) } },
  'with-checks-and-gates': { run: { 'fake/math/fake': pass(1) } },
  'with-hidden-tests': { run: { 'fake/slugify/fake': pass(1) }, docker: true },
  'with-guarded-files': { run: { 'fake/math/fake': pass(1) }, suites: { canary: fakePlan } },
  'with-trajectory-matchers': { run: { 'fake/math/fake': pass(1) } },
  'with-web-matchers': {
    run: { needs: 'ANTHROPIC_API_KEY, Docker and the network' },
    plain: inDocker('claude-code:claude-sonnet-5'),
  },
  'with-multi-turn': { run: { 'fake/math/fake': pass(1) } },
  'with-cases': { run: { 'fake/math/fake': pass(3) } },
  'with-skip': {
    run: { 'fake/math/fake': [...pass(3), 'skipped'] },
    files: ['adds-divide.eval.ts', 'adds-multiply.eval.ts', 'adds-subtract.eval.ts'],
  },
  'with-background-process': { run: { 'fake/server/fake': pass(1) } },

  // Judges
  'with-judge': { run: { 'fake/math/fake': pass(1) } },
  'with-jev': { run: { needs: 'TYPESAFE_AI_API_KEY' } },
  'with-judge-state': { run: { 'fake/math/fake': pass(1) } },
  'with-judge-on-output': { run: { 'fake/orders/fake': pass(1) } },
  'with-judge-providers': {
    run: { needs: 'ANTHROPIC_API_KEY and GOOGLE_GENERATIVE_AI_API_KEY' },
  },
  'with-fake-judge': { run: { 'fake/math/fake': pass(1) } },

  // Harnesses
  'with-many-agents': {
    run: { 'fake-quick/math/fake': pass(1), 'fake-careful/math/fake': pass(1) },
    plain: { harness: ['fake-careful', 'fake-quick'], sandbox: ['fake'] },
    agents: {
      agents: {
        harness: ['claude-code:claude-sonnet-5', 'codex:gpt-5.6-luna', 'cursor:composer-2.5'],
        sandbox: ['docker'],
      },
    },
  },
  'with-agent-edits': {
    run: {
      'fake-quick/math/fake': pass(2),
      'fake-careful/math/fake': pass(1),
      'oracle/math/fake': pass(1),
    },
    plain: { harness: ['fake-careful', 'fake-quick', 'oracle'], sandbox: ['fake'] },
    shared: (h) => ({ harness: [h, 'oracle'].sort(), sandbox: ['docker'] }),
    files: ['adds-multiply.eval.ts', 'adds-subtract.eval.ts'],
  },
  'with-reasoning-effort': {
    run: { 'fake[effort=low]/math/fake': pass(1), 'fake[effort=high]/math/fake': pass(1) },
    plain: { harness: ['fake[effort=high]', 'fake[effort=low]'], sandbox: ['fake'] },
    agents: {
      'claude-code-efforts': {
        harness: [
          'claude-code:claude-sonnet-5[effort=high]',
          'claude-code:claude-sonnet-5[effort=low]',
        ],
        sandbox: ['docker'],
      },
    },
  },
  'with-vercel-gateway': {
    run: { 'fake/math/fake': pass(1) },
    agents: { vercel: inDocker('claude-code:claude-sonnet-5') },
  },
  'with-vertex-gateway': {
    run: { 'fake/math/fake': pass(1) },
    agents: { vertex: inDocker('claude-code:claude-sonnet-5-5') },
    env: { GOOGLE_CLOUD_PROJECT: 'reeval-example' },
  },
  'with-fake-agent': { run: { 'fake/math/fake': pass(1) } },
  'with-oracle-canary': {
    run: { 'fake/math/docker': pass(1) },
    docker: true,
    plain: fakeInDocker,
    suites: { canary: fakeInDocker },
  },

  // Environments
  'with-skill': { run: { 'fake/math/fake': pass(1) } },
  'with-skill-sources': { run: { 'fake/four-sources/fake': pass(1) } },
  'with-rules': { run: { 'fake/math/fake': pass(1) } },
  'with-fixture': { run: { 'fake/csv/fake': pass(1) } },
  'with-git-workspace': { run: { 'fake/reeval-math/fake': pass(1) } },
  'with-setup': { run: { 'fake/users/fake': pass(1) } },
  'with-extend-environment': { run: { 'fake/math-with-docs/fake': pass(1) }, docker: true },
  'with-env': { run: { 'fake/shop-eur/fake': pass(1) } },
  'with-mcp': { run: { 'fake/acme-cli/fake': pass(1) } },
  'with-plugin': { run: { 'fake/acme-math/fake': pass(1) } },

  // Sandboxes
  'with-docker-install': {
    run: { 'fake/jq/docker+<install>': pass(1) },
    docker: true,
    ...ownSandbox('docker+<install>'),
  },
  'with-dockerfile': {
    run: { 'fake/shop/docker:sqlite': pass(1) },
    docker: true,
    ...ownSandbox('docker:sqlite'),
  },
  'with-python-image': {
    run: { 'fake/python/python': pass(1) },
    docker: true,
    ...ownSandbox('python'),
  },
  'with-dart': {
    run: { needs: 'Docker, or BOAT_API_KEY or DAYTONA_API_KEY' },
    ...ownSandbox('docker:dart:3.5'),
    agents: {
      boat: { harness: ['fake'], sandbox: ['docker:dart:3.5'] },
      daytona: { harness: ['fake'], sandbox: ['docker:dart:3.5'] },
    },
  },
  'with-podman': { run: { needs: 'Podman' }, ...ownSandbox('podman') },
  // No realAgent() / shared profiles: REEVAL_AGENT leaves the fake agent and sandbox.
  'with-mellifera': { run: { 'fake/-/fake': pass(1) }, shared: () => fakePlan },
  'with-resource-limits': {
    run: { 'fake/small/docker': pass(1) },
    docker: true,
    plain: fakeInDocker,
  },

  // Secrets and egress
  'with-brokered-secret': {
    run: { needs: 'Docker and GOOGLE_GENERATIVE_AI_API_KEY' },
    plain: fakeInDocker,
  },
  'with-secret-for-checks': {
    run: { 'fake/e2e/docker': pass(1) },
    docker: true,
    plain: fakeInDocker,
  },
  'with-strict-secrets': { run: { needs: 'Docker and the network' }, plain: fakeInDocker },
  'with-egress-deny-all': {
    run: { 'fake/math/docker': pass(1) },
    docker: true,
    plain: fakeInDocker,
  },
  'with-egress-allowlist': { run: { needs: 'Docker and the network' }, plain: fakeInDocker },
  'with-egress-allow-all': { run: { needs: 'Docker and the network' }, plain: fakeInDocker },

  // Compare
  'with-skill-lift': { run: { 'fake/math/fake': fail(4), 'fake/changelog/fake': pass(4) } },
  'with-compare-baseline': { run: { 'fake/math/fake': fail(4), 'fake/testing/fake': pass(4) } },
  'with-min-lift': { run: { 'fake/math/fake': fail(4), 'fake/jsdoc/fake': pass(4) } },
  'with-two-variants': {
    run: {
      'fake/math/fake': fail(4),
      'fake/errors-skill/fake': pass(4),
      'fake/errors-doc/fake': pass(4),
    },
    docker: true,
  },
  'with-rules-ab': {
    run: { 'fake/short-rules/fake': fail(4), 'fake/detailed-rules/fake': pass(4) },
  },
  'with-compare-questions': {
    run: { 'fake/math/fake': pass(4), 'fake/errors/fake': pass(4) },
    docker: true,
  },
  'with-compare-agents': {
    run: { needs: 'ANTHROPIC_API_KEY, OPENAI_API_KEY and Docker' },
    plain: { harness: ['claude-code:claude-sonnet-5', 'codex:gpt-5.6-luna'], sandbox: ['docker'] },
    shared: () => ({
      harness: ['claude-code:claude-sonnet-5', 'codex:gpt-5.6-luna'],
      sandbox: ['docker'],
    }),
  },
  'with-case-lift': { run: { 'fake/math/fake': fail(6), 'fake/jsdoc/fake': pass(6) } },
  'with-effort': { run: { 'fake/math/fake': pass(4), 'fake/project-layout/fake': pass(4) } },
  'with-skill-reads': {
    run: { 'fake/jsdoc/docker': pass(1) },
    docker: true,
    plain: fakeInDocker,
  },

  // Web UIs
  'with-capture': { run: { 'fake/site/fake': pass(1) }, agents: { docker: fakeInDocker } },
  'with-capture-journey': {
    run: { 'fake/pricing/fake': pass(1) },
    agents: { docker: fakeInDocker },
  },
  'with-capture-compare': {
    run: { 'fake/site/fake': pass(4), 'fake/brand/fake': pass(4) },
    agents: { docker: fakeInDocker },
  },

  // Running
  'with-profiles': {
    run: { 'fake/math/fake': pass(2) },
    suites: { pr: fakePlan, nightly: fakePlan },
  },
  'with-budget': { run: { 'fake/math/fake': [...pass(1), 'skipped', 'skipped'] }, exit: 1 },
  'with-tags': {
    run: { 'fake/math/fake': pass(2) },
    suites: { smoke: fakePlan },
    files: ['adds-a-tested-divide.eval.ts', 'adds-multiply.eval.ts'],
    filesBySuite: { smoke: ['adds-multiply.eval.ts'] },
  },
  'with-history': { run: { 'fake/math/fake': pass(1) } },
  'with-github-pr-gate': {
    run: { 'fake/math/fake': pass(1) },
    suites: { pr: fakePlan },
  },
  'with-concurrency': { run: { 'fake/math/fake': pass(8) } },

  // Results
  'with-query': { run: { 'fake/math/fake': fail(4), 'fake/changelog/fake': pass(4) } },
  'with-studio': { run: { 'fake/math/fake': pass(1) } },
  'with-analysis': { run: { 'fake/math/fake': pass(1) } },
  'with-reeval-mcp': { run: { 'fake/math/fake': fail(1) }, exit: 1 },

  // Real-world
  'with-bug-fix': { run: { 'fake/stats/fake': pass(1) } },
  'with-refactor': { run: { 'fake/records/fake': pass(1) } },
  'with-test-writing': {
    run: { 'fake/duration/fake': pass(1) },
    docker: true,
    suites: { canary: fakePlan },
  },
  'with-framework-migration': { run: { 'fake/commonjs/fake': pass(1) } },
  'with-dependency-upgrade': { run: { 'fake/strfmt-1/fake': pass(1) } },
  'with-docs-adherence': { run: { 'fake/notes/fake': pass(1) } },
  'with-sdk-usage': { run: { 'fake/acme-app/fake': pass(1) }, docker: true },
  'with-library-skill-lift': {
    run: { 'fake/page/fake': fail(4), 'fake/brand-guidelines/fake': pass(4) },
  },
  'with-recommendation': {
    run: { 'fake/-/fake': pass(4) },
    files: [
      'recommends-genkit-for-a-production-ai-feature.eval.ts',
      'recommends-genkit-over-a-rival.eval.ts',
    ],
  },
  'with-existing-codebase': { run: { needs: 'Docker and the network' } },
  'with-feedback-loop': { run: { 'fake/notes/fake': pass(1) } },
  'with-code-review': { run: { 'fake/search/fake': pass(1) }, suites: { canary: fakePlan } },
  'with-security-fix': { run: { 'fake/users/fake': pass(1) }, docker: true },
}

/** A copy of `examples/<name>` outside the repo, with `reeval` linked to this package. */
export async function copyOut(name: string): Promise<string> {
  const from = join(examples, name)
  const dir = tempDir(`${name}-copy`)
  // Another drive, on Windows, is outside too: relative() is then absolute.
  const fromRepo = relative(join(pkgRoot, '../..'), dir)
  assert.ok(fromRepo.startsWith('..') || isAbsolute(fromRepo), 'the copy is outside the repo')
  cpSync(from, dir, {
    recursive: true,
    filter: (src) => !/[/\\](node_modules|\.reeval)([/\\]|$)/.test(src.slice(from.length)),
  })
  // The README's way out: the example takes its own copy of the shared agents helper.
  cpSync(join(examples, 'agents.ts'), join(dir, 'agents.ts'))
  const config = join(dir, 'reeval.config.ts')
  writeFileSync(config, readFileSync(config, 'utf8').replace("'../agents.ts'", "'./agents.ts'"))
  await mkdir(join(dir, 'node_modules'))
  await symlink(pkgRoot, join(dir, 'node_modules/reeval'), 'dir')
  // examples/tsconfig.json is for the editor and `pnpm typecheck`; a copy runs without one.
  assert.equal(existsSync(join(dir, 'tsconfig.json')), false, `${name} has no tsconfig.json`)
  return dir
}

/** Runs `jobs` at most `n` at a time, in order. */
async function pooled<T>(jobs: (() => Promise<T>)[], n: number): Promise<T[]> {
  const out: T[] = []
  let next = 0
  const worker = async () => {
    while (next < jobs.length) {
      const i = next++
      out[i] = await (jobs[i] as () => Promise<T>)()
    }
  }
  await Promise.all(Array.from({ length: Math.min(n, jobs.length) }, worker))
  return out
}

type Cell = { harness: string; sandbox: string }
const sorted = (xs: string[]) => [...new Set(xs)].sort()

type PlanCheck = { label: string; suite?: string; agent?: string; want: Plan; files?: string[] }

/** What `dir` plans under a suite or REEVAL_AGENT preset. */
async function planOf(
  dir: string,
  check: PlanCheck,
  env?: Record<string, string>,
): Promise<{ files: string[]; plan: Plan }> {
  const args = ['run', '--dry-run', '--json', ...(check.suite ? ['--suite', check.suite] : [])]
  const runEnv = {
    ...env,
    ...(check.agent !== undefined ? { REEVAL_AGENT: check.agent } : {}),
  }
  const r = await runCli(dir, args, { env: runEnv })
  assert.equal(r.code, 0, `${args.join(' ')} (${check.label})\n${r.stdout}${r.stderr}`)
  const evals: { file: string; cells: Cell[] }[] = JSON.parse(r.stdout).evals
  const cells = evals.flatMap((e) => e.cells)
  return {
    files: sorted(evals.map((e) => e.file)),
    plan: {
      harness: sorted(cells.map((c) => c.harness)),
      // An install layer's sandbox id ends in a hash of its commands.
      sandbox: sorted(
        cells.map((c) => c.sandbox.replace(/^docker\+[0-9a-f]+$/, 'docker+<install>')),
      ),
    },
  }
}

/** Every preset and suite `name` plans under, with what it should plan there. */
function expected(name: string, e: Example): PlanCheck[] {
  const defaultFiles = e.files ?? [`${name}.eval.ts`]
  return [
    { label: '(plain)', want: e.plain ?? fakePlan, files: defaultFiles },
    ...Object.entries(SHARED).map(([a, h]) => ({
      label: `REEVAL_AGENT=${a}`,
      agent: a,
      want: (e.shared ?? inDocker)(h),
      files: defaultFiles,
    })),
    ...Object.entries(e.agents ?? {}).map(([a, want]) => ({
      label: `REEVAL_AGENT=${a}`,
      agent: a,
      want,
      files: defaultFiles,
    })),
    ...Object.entries(e.suites ?? {}).map(([s, want]) => ({
      label: `--suite ${s}`,
      suite: s,
      want,
      files: e.filesBySuite?.[s] ?? defaultFiles,
    })),
  ]
}

/** Plans and, where it's key-free and needs no Docker, runs `name` copied out of the repo. */
export async function checkExample(name: string, e: Example): Promise<void> {
  const dir = await copyOut(name)
  await planExample(name, e, dir)
  if ('needs' in e.run || e.docker) return
  await runExample(dir, e, e.run)
}

/** Plans `dir`, a copy of `name`, under every preset and suite, against its row. */
async function planExample(name: string, e: Example, dir: string): Promise<void> {
  const checks = expected(name, e)
  const got = await pooled(
    checks.map((c) => () => planOf(dir, c, e.env)),
    Math.max(2, availableParallelism()),
  )
  checks.forEach((c, i) => {
    const { files, plan } = got[i] as { files: string[]; plan: Plan }
    assert.deepEqual(files, c.files, `${name} ${c.label}`)
    assert.deepEqual(plan, c.want, `${name} ${c.label}`)
  })
}

/** Runs `dir` with no profile and checks each cell's outcomes against `want`. */
async function runExample(dir: string, e: Example, want: Record<string, string[]>): Promise<void> {
  const run = await runCli(dir, ['run'], { timeoutMs: 300_000, env: e.env })
  const ran: Record<string, string[]> = {}
  for (const a of readRun(dir).evals.flatMap((x) => x.trials)) {
    const cell = a.cell.replace(/\/docker\+[0-9a-f]+$/, '/docker+<install>')
    ran[cell] = [...(ran[cell] ?? []), a.outcome].sort()
  }
  if (!e.flaky) {
    assert.equal(run.code, e.exit ?? 0, run.stdout + run.stderr)
    assert.deepEqual(ran, want, run.stdout)
    return
  }
  assert.ok([0, 1].includes(run.code), run.stdout + run.stderr)
  const counts = (r: Record<string, string[]>) =>
    Object.fromEntries(Object.entries(r).map(([cell, outcomes]) => [cell, outcomes.length]))
  assert.deepEqual(counts(ran), counts(want), run.stdout)
  for (const outcome of Object.values(ran).flat()) assert.match(outcome, /^(pass|fail)$/)
}

/** Whether this machine's Docker has reeval's image, which the Docker examples' runs need. */
function dockerReady(): boolean {
  try {
    execFileSync('docker', ['image', 'inspect', DEFAULT_IMAGE], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

/**
 * The `shard`th of `of` slices of the table, each example a test, and each Docker example's run
 * another, named `… runs in Docker` (ci.yml's `DOCKER_EXAMPLES` picks them for the Docker tier).
 */
export function exampleTests(shard: number, of: number): void {
  const names = Object.keys(EXAMPLES)
    .sort()
    .filter((_, i) => i % of === shard - 1)
  const docker = names.some((n) => EXAMPLES[n]?.docker) && {
    skip:
      !dockerReady() &&
      process.env.REEVAL_TEST_REQUIRE_DOCKER !== '1' &&
      `needs Docker and ${DEFAULT_IMAGE}`,
    timeout: 600_000,
  }
  for (const name of names) {
    const e = EXAMPLES[name] as Example
    const what = e.docker
      ? 'plans (running it needs Docker)'
      : 'needs' in e.run
        ? `plans (running it needs ${e.run.needs})`
        : 'plans and runs key-free'
    test(`examples/${name} copied out of the repo ${what}`, { timeout: 600_000 }, () =>
      checkExample(name, e),
    )
    if (!e.docker || !docker || 'needs' in e.run) continue
    const want = e.run
    test(`examples/${name} copied out of the repo runs in Docker`, docker, async () =>
      runExample(await copyOut(name), e, want),
    )
  }
}

export const exampleDirs = () =>
  readdirSync(examples, { withFileTypes: true })
    .filter((d) => d.isDirectory() && d.name.startsWith('with-'))
    .map((d) => d.name)
    .sort()
