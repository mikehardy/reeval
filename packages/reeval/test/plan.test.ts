// Tier P: "given this config and these evals, the matrix is Y". Each case runs
// `reeval run --dry-run --json` on a directory under test/plan/ and compares the normalized matrix
// with test/plan/<dir>/expected/<case>.txt. REEVAL_UPDATE_SNAPSHOTS=1 rewrites them; review the diff.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { availableParallelism } from 'node:os'
import { delimiter, join } from 'node:path'
import { describe, test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { encodeKeyEnvelope } from '../src/sandbox/mellifera-sdk/key-envelope.ts'
import { fakeConfig, project, runCli } from './helpers.ts'
import { fixture } from './support/fixture.ts'
import { matchFile, type PlanCase, planJson, renderPlan } from './support/plan.ts'
import { syncPythonFixtureProject } from './support/python-fixture.ts'

/** Plan-only mlf1 key: loopback origin in the envelope, no MELLIFERA_BASE_URL. */
const PLAN_MLF1_KEY = encodeKeyEnvelope({
  url: 'http://127.0.0.1:9',
  federationId: 'fed-plan-mlf1',
  pins: [],
  secret: 'a'.repeat(64),
})
const MELLIFERA_UNSET = {
  MELLIFERA_API_KEY: '',
  MELLIFERA_BASE_URL: '',
  MELLIFERA_KNOWN_HOSTS: '',
  MELLIFERA_REQUESTER_KEY: '',
}

/** The plan as on a host without Docker, whose image stages name the tags they'd build. */
const NO_DOCKER = { DOCKER_HOST: 'unix:///nonexistent/reeval-plan.sock' }
/** The cost cases' Composer price, over a models.dev cache in the project, so none fetches it. */
const PRICES = { REEVAL_PRICES: 'prices.json', XDG_CACHE_HOME: '.cache' }
/** Cursor's model catalog for `test-key`, as the run reads it back from its cache within the hour. */
const CURSOR_CATALOG = { CURSOR_API_KEY: 'test-key', XDG_CACHE_HOME: '.cache' }
const option = (...values: string[]) => values.map((value) => ({ value }))
const CURSOR_MODELS = [
  { id: 'composer-2.5', parameters: [{ id: 'fast', values: option('false', 'true') }] },
  {
    id: 'gpt-5.6-luna',
    parameters: [
      { id: 'reasoning', values: option('low', 'medium', 'high') },
      { id: 'fast', values: option('false', 'true') },
    ],
  },
]
const cursorCatalog = (dir: string, items: unknown[] = CURSOR_MODELS) => {
  const name = createHash('sha256').update('test-key').digest('hex').slice(0, 16)
  mkdirSync(join(dir, '.cache/reeval'), { recursive: true })
  writeFileSync(
    join(dir, `.cache/reeval/cursor-models-${name}.json`),
    JSON.stringify({ fetchedAt: new Date().toISOString(), items }),
  )
}
const CATALOG_STUB = pathToFileURL(join(import.meta.dirname, 'support/cursor-catalog.mjs')).href
const CATALOG_READ = 'catalog https://api.cursor.com/v1/models'
/** A fresh catalog read served from `items` with every other connection refused, and what it read. */
const stubbedCatalog = (dir: string, items: unknown[] = CURSOR_MODELS) => {
  const log = join(dir, 'network.log')
  const catalog = join(dir, 'catalog.json')
  writeFileSync(log, '')
  writeFileSync(catalog, JSON.stringify(items))
  return {
    env: {
      NODE_OPTIONS: `--import ${CATALOG_STUB}`,
      REEVAL_TEST_NETWORK_LOG: log,
      REEVAL_TEST_CURSOR_CATALOG: catalog,
    },
    reads: () => readFileSync(log, 'utf8').split('\n').filter(Boolean),
  }
}
/**
 * The links and files git leaves out: the skill's symlinks (to a file and a directory outside
 * it, one inside, one broken), a `.env` file and a lockfile.
 */
const linkInputs = (dir: string) => {
  const guide = join(dir, 'skills/guide')
  symlinkSync('../../../shared/notes.md', join(guide, 'references/notes.md'))
  symlinkSync('../../shared/more', join(guide, 'more'))
  symlinkSync('ref.md', join(guide, 'references/alias.md'))
  symlinkSync('missing.md', join(guide, 'references/broken.md'))
  writeFileSync(join(dir, '.env'), 'GREETING=hello\n')
  writeFileSync(join(dir, 'package-lock.json'), '{}\n')
}
/** A cloud run goes into the project `reeval link` linked, so the cloud cases are linked. */
const linkCloud = (dir: string) => {
  mkdirSync(join(dir, '.reeval'), { recursive: true })
  writeFileSync(
    join(dir, '.reeval/project.json'),
    JSON.stringify({ orgId: 'org_a', projectId: 'proj_a' }),
  )
}
const modelsDev = async (dir: string) => {
  const { seedModelsDev } = await import('./support/cost.ts')
  seedModelsDev(dir)
}

export const cases: PlanCase[] = [
  { dir: 'matrix', name: 'default', args: [] },
  { dir: 'matrix', name: 'trials-override', args: ['--trials', '1'] },
  { dir: 'trials-default', name: 'default', args: [] },
  { dir: 'trials-default', name: 'trials-flag', args: ['--trials', '2'] },
  { dir: 'trials-default', name: 'config-trials', args: ['--config', 'reeval.once.config.ts'] },
  { dir: 'trials-default', name: 'profile-defaults', args: ['--suite', 'two'] },
  { dir: 'trials-default', name: 'profile-limit', args: ['--suite', 'pr'] },
  {
    dir: 'trials-default',
    name: 'profile-limit-capped',
    args: ['--suite', 'pr', 'compare-trials-2'],
  },
  { dir: 'trials-default', name: 'compare-off', args: ['--suite', 'off'] },
  { dir: 'best-of', name: 'default', args: [] },
  { dir: 'best-of', name: 'trials-override', args: ['--trials', '2'] },
  { dir: 'best-of', name: 'limited', args: ['--suite', 'pr'] },
  { dir: 'best-of', name: 'profile-defaults', args: ['--suite', 'nightly'] },
  { dir: 'best-of', name: 'yaml', args: ['--config', 'reeval.best-of.yml'] },
  {
    dir: 'best-of',
    name: 'yaml-limited',
    args: ['--config', 'reeval.best-of.yml', '--suite', 'pr'],
  },
  { dir: 'compare', name: 'baseline-and-variants', args: ['evals/variants/'] },
  { dir: 'compare', name: 'independent', args: ['evals/independent.eval.ts'] },
  { dir: 'compare', name: 'baseline', args: ['evals/baseline.eval.ts'] },
  {
    dir: 'compare',
    name: 'baseline-off',
    args: ['--suite', 'off', 'evals/baseline.eval.ts'],
  },
  { dir: 'compare', name: 'harness-scoped', args: ['evals/scoped.eval.ts'] },
  {
    dir: 'compare',
    name: 'harness-scoped-dropped',
    args: ['--suite', 'one', 'evals/scoped.eval.ts'],
  },
  {
    dir: 'compare',
    name: 'harness-scoped-dropped-pinned',
    args: ['--suite', 'one-off', 'evals/scoped-pinned.eval.ts'],
  },
  { dir: 'compare', name: 'cases', args: ['evals/cases/'] },
  { dir: 'compare', name: 'cases-filtered', args: ['evals/cases/', 'cases/keyed#grace'] },
  {
    dir: 'compare',
    name: 'mixed-filter',
    args: ['evals/variants/', '--cell', 'b/skilled/docker'],
  },
  { dir: 'compare', name: 'study', args: ['evals/study.eval.ts'] },
  { dir: 'targets', name: 'targets', args: [] },
  { dir: 'targets', name: 'in-ci', args: [], env: { CI: 'true' } },
  {
    dir: 'targets',
    name: 'in-ci-config-target',
    args: ['--suite', 'blocking'],
    env: { CI: 'true' },
  },
  { dir: 'where', name: 'where', args: [] },
  { dir: 'where', name: 'trait', args: ['--trait', 'stack=next'] },
  { dir: 'where', name: 'trait-list', args: ['--trait', 'auth=clerk', '--trait', 'stack=next'] },
  { dir: 'where', name: 'trait-none', args: ['--trait', 'auth=clerk', '--trait', 'stack=vite'] },
  { dir: 'compare', name: 'verdicts', args: ['evals/verdicts/'] },
  {
    dir: 'compare',
    name: 'verdicts-filtered',
    args: ['evals/verdicts/', '--cell', 'b/skilled/docker'],
  },
  {
    dir: 'compare',
    name: 'verdicts-some-cases',
    args: ['evals/verdicts/', 'verdicts/six-cases#a'],
  },
  { dir: 'compare', name: 'off-study', args: ['--suite', 'off', 'evals/study.eval.ts'] },
  { dir: 'compare', name: 'questions', args: ['evals/questions/'] },
  {
    dir: 'compare',
    name: 'questions-dropped',
    args: ['--suite', 'off', 'evals/questions/'],
  },
  { dir: 'compare', name: 'questions-group', args: ['evals/questions-group/'] },
  { dir: 'compare', name: 'questions-model', args: ['evals/questions-model/'] },
  {
    dir: 'compare',
    name: 'questions-profile-judge',
    args: ['evals/questions/'],
    env: { REEVAL_TEST_JUDGED: '1' },
  },
  { dir: 'compare', name: 'questions-trials', args: ['evals/questions-trials/'] },
  {
    dir: 'compare',
    name: 'questions-one-harness',
    args: ['--suite', 'one', 'evals/questions-trials/'],
  },
  { dir: 'profiles', name: 'local-none', args: [] },
  { dir: 'profiles', name: 'pr-in-ci', args: [], env: { CI: 'true' } },
  { dir: 'profiles', name: 'nightly', args: ['--suite', 'nightly'] },
  { dir: 'oracle', name: 'oracle', args: [], env: { REEVAL_ORACLE_MODE: 'oracle' } },
  { dir: 'oracle', name: 'canary', args: [], env: { REEVAL_ORACLE_MODE: 'canary' } },
  { dir: 'yaml', name: 'default', args: [] },
  { dir: 'yaml', name: 'pr-in-ci', args: [], env: { CI: 'true' } },
  { dir: 'yaml', name: 'nightly', args: ['--suite', 'nightly'] },
  { dir: 'yaml', name: 'config-flag', args: ['--config', 'reeval.staging.yml'] },
  { dir: 'yaml-paths', name: 'from-above', args: ['--config', 'project/reeval.yaml'] },
  { dir: 'ts-paths', name: 'from-above', args: ['--config', 'project/reeval.config.ts'] },
  {
    dir: 'tree-paths',
    name: 'tree-from-above',
    args: ['--config', 'project/reeval.config.ts'],
  },
  {
    dir: 'tree-paths',
    name: 'helpers-from-above',
    args: ['--config', 'project/reeval.config.ts', 'a-compare'],
  },
  {
    dir: 'python',
    name: 'hello',
    args: ['hello.eval'],
    prepare: (dir) => syncPythonFixtureProject(dir),
  },
  {
    dir: 'python',
    name: 'dataclass-future',
    args: ['dataclass-future.eval'],
    prepare: (dir) => syncPythonFixtureProject(dir),
  },
  { dir: 'gateway', name: 'default', args: ['--config', 'reeval.default.config.ts'] },
  { dir: 'gateway', name: 'listed', args: [] },
  {
    dir: 'gateway',
    name: 'profile-list',
    args: ['--config', 'reeval.default.config.ts'],
    env: { REEVAL_TEST_GATEWAY: 'listed' },
  },
  { dir: 'gateway', name: 'profile-pin', args: ['--suite', 'pinned'] },
  { dir: 'gateway', name: 'yaml', args: ['--config', 'reeval.data.yaml'] },
  { dir: 'gateway', name: 'vercel', args: ['--config', 'reeval.vercel.config.ts'] },
  {
    dir: 'gateway',
    name: 'vercel-pin',
    args: ['--config', 'reeval.vercel.config.ts'],
    env: { REEVAL_TEST_VERCEL_PIN: '1' },
  },
  { dir: 'gateway', name: 'vercel-yaml', args: ['--config', 'reeval.vercel.yaml'] },
  {
    dir: 'gateway',
    name: 'vercel-base-url',
    args: ['--config', 'reeval.vercel.config.ts'],
    env: { AI_GATEWAY_BASE_URL: 'https://gw.example/proxy' },
  },
  { dir: 'gateway-strict', name: 'strict', args: [] },
  { dir: 'gateway-strict', name: 'strict-yaml', args: ['--config', 'reeval.strict.yaml'] },
  { dir: 'gateway', name: 'openrouter', args: ['--config', 'reeval.openrouter.config.ts'] },
  {
    dir: 'gateway',
    name: 'openrouter-fallbacks',
    args: ['--config', 'reeval.openrouter.config.ts'],
    env: { REEVAL_TEST_FALLBACKS: '1' },
  },
  { dir: 'gateway', name: 'openrouter-yaml', args: ['--config', 'reeval.openrouter.yaml'] },
  { dir: 'gateway', name: 'vertex-yaml', args: ['--config', 'reeval.vertex.yaml'] },
  { dir: 'selection', name: 'only-local', args: [] },
  { dir: 'selection', name: 'tags', args: ['--tag', 'slow', '--tag', '!flaky'] },
  { dir: 'selection', name: 'group-and-eval-filter', args: ['slow/big'] },
  { dir: 'ids', name: 'default', args: [] },
  { dir: 'ids', name: 'nested', args: ['nested/deep'] },
  { dir: 'ids', name: 'case', args: ['with-case#x'] },
  { dir: 'ids', name: 'glob', args: ['nested/*'] },
  { dir: 'skip', name: 'reason', args: [] },
  { dir: 'agents-profile', name: 'replaces', args: ['--suite', 'ci'] },
  { dir: 'builtin-graders', name: 'builtin-graders', args: [] },
  { dir: 'graders', name: 'defaults', args: [] },
  { dir: 'graders', name: 'profile-defaults', args: ['--suite', 'ci'] },
  { dir: 'revision', name: 'cascade', args: [] },
  { dir: 'filters', name: 'dir-named-like-cell', args: ['right'] },
  { dir: 'filters', name: 'dir-path-only', args: ['evals/right'] },
  { dir: 'filters', name: 'id-not-substring', args: ['skill'] },
  { dir: 'filters', name: 'dir-path-not-substring', args: ['evals/skill'] },
  { dir: 'filters', name: 'file-name-at-segment', args: ['add.eval'] },
  { dir: 'images', name: 'install-from-dockerfile', args: ['own-dockerfile'], env: NO_DOCKER },
  { dir: 'images', name: 'plugin-builds', args: ['built-plugins'], env: NO_DOCKER },
  { dir: 'harnesses', name: 'claude-code', args: [] },
  { dir: 'harness-edits', name: 'data-and-functions', args: [] },
  { dir: 'antigravity', name: 'antigravity', args: [] },
  { dir: 'opencode', name: 'opencode', args: [] },
  { dir: 'opencode', name: 'bedrock-region', args: ['bedrock'], env: { AWS_REGION: 'eu-west-1' } },
  { dir: 'goose', name: 'goose', args: [] },
  { dir: 'pi', name: 'pi', args: [] },
  { dir: 'codex', name: 'codex', args: [] },
  { dir: 'grok-build', name: 'grok-build', args: [] },
  { dir: 'fx', name: 'fx', args: [] },
  { dir: 'cursor', name: 'cursor', args: [] },
  { dir: 'effort', name: 'effort', args: [] },
  { dir: 'harness-options', name: 'harness-options', args: [] },
  { dir: 'default-effort', name: 'no-cursor-key', args: [] },
  {
    dir: 'default-effort',
    name: 'cursor-catalog',
    args: [],
    env: CURSOR_CATALOG,
    prepare: cursorCatalog,
  },
  {
    dir: 'secrets',
    name: 'brokered',
    args: [
      'a-preset-host',
      'a-variant-brokers*',
      'a-token-in-the-eval*',
      'mcp-headers-go-to-their-server',
    ],
  },
  {
    dir: 'secrets',
    name: 'plain-headers',
    args: [
      'plain-mcp-headers*',
      'a-header-from-the-profile*',
      'a-plain-header-from-a-declaration-tree',
    ],
    env: { REEVAL_TEST_HEADERS: '1' },
  },
  { dir: 'secrets', name: 'plain-env', args: ['plain-env-strings*'] },
  { dir: 'secrets', name: 'ordinary-env', args: ['ordinary-env'] },
  {
    dir: 'egress',
    name: 'cascade',
    args: [
      'secret-and-mcp-hosts*',
      'hosts-the-policy*',
      'the-config-policy',
      'an-environment-replaces*',
      'an-extend-child-replaces*',
      'the-default-list*',
      'equal-phases-are-one*',
      '*the-eval-replaces*',
      'a-group-replaces*',
      'an-unset-phase-keeps*',
    ],
  },
  {
    dir: 'egress',
    name: 'phases',
    args: [
      'an-environment-sets-each-phase',
      'an-unset-phase-keeps*',
      'a-plain-policy-on-the-eval*',
      'a-phase-on-the-eval*',
      'a-group-sets-setup*',
      'an-extend-child-sets-setup*',
      'equal-phases-are-one*',
      'a-variant-changes-only-setup',
      'each-restricted-phase-gets*',
    ],
  },
  {
    dir: 'egress',
    name: 'profile-defaults',
    args: [
      'the-config-policy',
      'an-environment-replaces*',
      'an-extend-child-replaces*',
      'the-default-list*',
      'equal-phases-are-one*',
      '*the-eval-replaces*',
      'a-group-replaces*',
      'an-unset-phase-keeps*',
    ],
    env: { REEVAL_TEST_EGRESS: 'locked' },
  },
  {
    dir: 'egress',
    name: 'profile-setup',
    args: [
      'the-config-policy',
      'an-environment-replaces*',
      'an-extend-child-replaces*',
      'the-default-list*',
      'equal-phases-are-one*',
      '*the-eval-replaces*',
      'a-group-replaces*',
      'an-unset-phase-keeps*',
    ],
    env: { REEVAL_TEST_EGRESS: 'setup-open' },
  },
  {
    dir: 'egress',
    name: 'phased-config',
    args: [
      '--config',
      'reeval.phased.config.ts',
      'the-config-policy',
      'an-environment-replaces*',
      'an-extend-child-replaces*',
      'the-default-list*',
      'equal-phases-are-one*',
      '*the-eval-replaces*',
      'a-group-replaces*',
      'an-unset-phase-keeps*',
    ],
    env: { REEVAL_TEST_EGRESS: 'agent-locked' },
  },
  {
    dir: 'egress',
    name: 'default-proxy',
    args: ['--config', 'reeval.default.config.ts', 'the-default-sends-everything*'],
  },
  {
    dir: 'egress',
    name: 'allow-all-on-ci',
    args: ['--config', 'reeval.default.config.ts', 'the-default-sends-everything*'],
    env: { GITHUB_ACTIONS: 'true' },
  },
  { dir: 'privileges', name: 'levels', args: [] },
  { dir: 'tart', name: 'two-vms', args: ['--concurrency', '8', 'builds-the-app'] },
  { dir: 'tart', name: 'hosts', args: ['--concurrency', '8', 'evals/hosts.eval.ts'] },
  { dir: 'cloud', name: 'config', args: ['evals/a.eval.ts'], prepare: linkCloud },
  { dir: 'cloud', name: 'local-flag', args: ['--local', 'evals/a.eval.ts'], prepare: linkCloud },
  {
    dir: 'cloud',
    name: 'profile-keeps',
    args: ['--suite', 'there', 'evals/a.eval.ts'],
    prepare: linkCloud,
  },
  { dir: 'cloud', name: 'docker-placed', args: ['evals/docker.eval.ts'], prepare: linkCloud },
  {
    dir: 'cloud',
    name: 'docker-here',
    args: ['--local', 'evals/docker.eval.ts'],
    prepare: linkCloud,
  },
  {
    dir: 'cloud',
    name: 'ci-without',
    args: ['--config', 'reeval.local.config.ts', 'evals/a.eval.ts'],
    prepare: linkCloud,
    env: { CI: 'true', REEVAL_CLOUD_URL: 'https://platform.test', REEVAL_TOKEN: 'token' },
  },
  {
    dir: 'cloud',
    name: 'ci-flag',
    args: ['--config', 'reeval.local.config.ts', '--cloud', 'evals/a.eval.ts'],
    prepare: linkCloud,
    env: { CI: 'true' },
  },
  { dir: 'privileges', name: 'profile', args: [], env: { REEVAL_ROOTED: '1' } },
  { dir: 'workspace', name: 'git', args: [] },
  { dir: 'files', name: 'directory', args: [] },
  { dir: 'inputs', name: 'inputs', args: [], env: NO_DOCKER, inputs: true, prepare: linkInputs },
  {
    dir: 'plugins',
    name: 'parts',
    args: ['every-part-2', 'only-skills-and-mcp', 'child-replaces-the-review-plugin'],
  },
  { dir: 'plugins', name: 'remote', args: ['remote-plugins*'] },
  { dir: 'plugins', name: 'fetches-at-start', args: ['npx-under*', 'npx-with*'] },
  { dir: 'plugins', name: 'marketplace', args: ['marketplace'] },
  {
    dir: 'plugins',
    name: 'claude-code-and-grok-build',
    args: ['--config', 'reeval.claude-grok.config.ts', 'namespaced'],
  },
  {
    dir: 'plugins',
    name: 'antigravity-and-cursor',
    args: ['--config', 'reeval.antigravity-cursor.config.ts', 'every-part*'],
  },
  {
    dir: 'plugins',
    name: 'opencode-pi-and-fx',
    args: ['--config', 'reeval.opencode-pi-fx.config.ts', '*loads-the-plugin*'],
  },
  {
    dir: 'plugins',
    name: 'codex-and-goose',
    args: ['--config', 'reeval.codex-goose.config.ts', 'skills-and-mcp'],
  },
  { dir: 'capture', name: 'options', args: [] },
  {
    dir: 'environments',
    name: 'images',
    args: ['node-22', 'node-24', 'same-image-other-env', 'install-on-22'],
  },
  { dir: 'environments', name: 'podman', args: ['podman*'] },
  { dir: 'environments', name: 'mellifera', args: ['mellifera*'] },
  {
    dir: 'environments',
    name: 'mellifera-keyless',
    args: ['mellifera-auto'],
    env: MELLIFERA_UNSET,
  },
  {
    dir: 'environments',
    name: 'mellifera-mlf1',
    args: ['mellifera-auto'],
    env: { ...MELLIFERA_UNSET, MELLIFERA_API_KEY: PLAN_MLF1_KEY },
  },
  {
    dir: 'providers',
    name: 'none',
    args: ['the-default-sandbox', 'a-toolchain-image', 'a-prebuilt-image', 'real-harnesses'],
  },
  {
    dir: 'providers',
    name: 'boat',
    args: ['the-default-sandbox'],
    env: { REEVAL_TEST_PROVIDER: 'boat' },
  },
  {
    dir: 'providers',
    name: 'boat-large',
    args: ['the-default-sandbox'],
    env: { REEVAL_TEST_PROVIDER: 'boat-large' },
  },
  {
    dir: 'providers',
    name: 'boat-pooled',
    args: ['the-default-sandbox'],
    env: { REEVAL_TEST_PROVIDER: 'boat-pooled' },
  },
  { dir: 'providers', name: 'boat-deny-all', args: ['--config', 'reeval.deny.config.ts', 'deny'] },
  {
    dir: 'providers',
    name: 'daytona',
    args: ['the-default-sandbox'],
    env: { REEVAL_TEST_PROVIDER: 'daytona' },
  },
  {
    dir: 'providers',
    name: 'daytona-shared',
    args: ['evals/shared.eval.ts'],
    env: { REEVAL_TEST_PROVIDER: 'daytona-shared' },
  },
  {
    dir: 'providers',
    name: 'vercel',
    args: ['evals/the-default-sandbox.eval.ts', 'evals/a-prebuilt-image.eval.ts'],
    env: { REEVAL_TEST_PROVIDER: 'vercel' },
  },
  {
    dir: 'providers',
    name: 'vercel-pooled',
    args: ['the-default-sandbox'],
    env: { REEVAL_TEST_PROVIDER: 'vercel-pooled' },
  },
  {
    dir: 'providers',
    name: 'config-provider',
    args: ['--config', 'reeval.deny.config.ts', 'deny'],
  },
  {
    dir: 'providers',
    name: 'profile-provider',
    args: ['--config', 'reeval.boat.config.ts', 'the-default-sandbox'],
    env: { REEVAL_TEST_PROVIDER: 'daytona' },
  },
  {
    dir: 'providers',
    name: 'fake-on-provider',
    args: ['--config', 'reeval.boat.config.ts', 'fake'],
  },
  { dir: 'environments', name: 'cloud', args: ['cloud*'] },
  {
    dir: 'environments',
    name: 'extend-replace',
    args: ['parent-image', 'child-replaces-sandbox', 'child-keeps-parent-sandbox'],
  },
  { dir: 'environments', name: 'baseline-over-config', args: ['compare'] },
  { dir: 'environments', name: 'inherit-config', args: ['inherit'] },
  {
    dir: 'environments',
    name: 'list',
    args: [
      'a-grid',
      'add-as-data',
      'add-as-a-function',
      'both-stacks-inherits-the-list',
      'both-stacks-only-as-data',
      'both-stacks-only-as-a-function',
      'both-stacks-a-compare-replaces-it',
    ],
  },
  { dir: 'environments', name: 'traits', args: ['traits'] },
  {
    dir: 'environments',
    name: 'empty-baseline',
    args: ['--config', 'reeval.empty.config.ts', 'empty'],
  },
  { dir: 'cost', name: 'no-history', args: [], cost: true, env: PRICES, prepare: modelsDev },
  {
    dir: 'cost',
    name: 'history',
    args: [],
    cost: true,
    env: PRICES,
    async prepare(dir) {
      await modelsDev(dir)
      const { writePastCostRuns } = await import('./support/cost.ts')
      writePastCostRuns(dir)
    },
  },
  {
    dir: 'cost',
    name: 'unpriced',
    args: ['--config', 'reeval.unpriced.config.ts'],
    cost: true,
    env: PRICES,
    prepare: modelsDev,
  },
  {
    dir: 'cost',
    name: 'file-offline',
    args: [],
    cost: true,
    env: PRICES,
    async prepare(dir) {
      const { seedModelsDevFailure } = await import('./support/cost.ts')
      seedModelsDevFailure(dir)
    },
  },
  { dir: 'cost', name: 'tokens-only', args: [], cost: true },
  {
    dir: 'resume',
    name: 'stopped-staging',
    args: ['--resume'],
    async prepare(dir) {
      const { writeStoppedStaging } = await import('./support/resume.ts')
      writeStoppedStaging(dir, '20260101T000000Z_nogit_test_abcd', [
        { file: 'evals/done.eval.ts', cell: 'fake/-/docker' },
      ])
    },
  },
  {
    dir: 'resume',
    name: 'retry-errors',
    args: ['--retry-errors'],
    async prepare(dir) {
      const { writeScratch } = await import('./support/resume.ts')
      writeScratch(dir, '20260101T000000Z_nogit_test_abcd', 'complete', [
        { key: 'done # fake/-/docker#1', outcome: 'pass' },
        { key: 'leftover # fake/-/docker#1', outcome: 'infra_error' },
      ])
    },
  },
]

// Each case starts an `reeval` and its worker. All 25 at once swamp a small CI runner (Windows'
// has 4 CPUs) until each takes over 30 s; as many at a time as there are CPUs keeps each quick.
const CLIS = availableParallelism()

describe('plan snapshots', { concurrency: CLIS }, () => {
  for (const c of cases) {
    test(`${c.dir}: ${c.name}`, async () => {
      matchFile(
        `plan/${c.dir}/expected/${c.name}.txt`,
        renderPlan(await planJson(c), { cost: c.cost ?? false, inputs: c.inputs ?? false }),
      )
    })
  }
})

describe('the JSON plan', { concurrency: CLIS }, () => {
  test('is one document with the host-dependent fields the snapshots leave out', async () => {
    const plan = await planJson({ dir: 'matrix', args: [] })
    assert.deepEqual(Object.keys(plan), [
      'runId',
      'suite',
      'totals',
      'budget',
      'concurrency',
      'estimateMs',
      'cost',
      'warnings',
      'sandboxWarnings',
      'hints',
      'evals',
      'excluded',
      'images',
      'inputs',
      'secrets',
    ])
    assert.deepEqual(plan.secrets, [], 'the fake agent and judge read no secret')
    assert.match(plan.runId ?? '', /^\d{8}T\d{6}Z_/)
    assert.ok(plan.concurrency >= 1)
    assert.equal(
      plan.estimateMs,
      plan.totals.trials * 30_000,
      'the fake agent in a Docker sandbox is estimated at its 30s setup a trial',
    )
  })

  test('mellifera() without MELLIFERA_* plans and names the missing API key', async () => {
    const plan = await planJson({
      dir: 'environments',
      args: ['mellifera-auto'],
      env: MELLIFERA_UNSET,
    })
    assert.equal(plan.totals.evals, 1)
    assert.ok(plan.secrets.includes('MELLIFERA_API_KEY'), plan.secrets.join(', '))
    assert.ok(
      plan.secrets.includes('MELLIFERA_BASE_URL'),
      'without a key, plan also names the origin variable a raw bearer would need',
    )
  })

  test('mellifera() with an mlf1 key plans without MELLIFERA_BASE_URL', async () => {
    const plan = await planJson({
      dir: 'environments',
      args: ['mellifera-auto'],
      env: { ...MELLIFERA_UNSET, MELLIFERA_API_KEY: PLAN_MLF1_KEY },
    })
    assert.equal(plan.totals.evals, 1)
    assert.ok(plan.secrets.includes('MELLIFERA_API_KEY'), plan.secrets.join(', '))
    assert.equal(
      plan.secrets.includes('MELLIFERA_BASE_URL'),
      false,
      'an mlf1 envelope carries the core origin',
    )
  })

  test('with no history, the fake agent in the fake sandbox is estimated at 1s a trial', async () => {
    const plan = await planJson({ dir: 'profiles', args: [] })
    assert.ok(plan.totals.trials > 0)
    assert.equal(plan.estimateMs, plan.totals.trials * 1000)
  })

  test("where runs whatever --trait leaves: its refusals and excluded pairs don't depend on the flags", async () => {
    const env = `import { defineEval, defineEnvironment } from 'reeval'
const next = defineEnvironment('next-app', { traits: { stack: 'next' } })
const vite = defineEnvironment('vite-app', { traits: { stack: 'vite' } })
`
    const config = { 'reeval.config.ts': fakeConfig() }
    const typo = await project('where-trait-typo', {
      ...config,
      'evals/w.eval.ts': `${env}export default defineEval({
  cases: [{ key: 'a' }, { key: 'b' }],
  environment: [next, vite],
  where: ({ environment }) => environment.traits.stak === 'next',
  task: async () => {},
})
`,
    })
    for (const args of [[], ['--trait', 'stack=next'], ['--trait', 'stack=astro']]) {
      const r = await runCli(typo.dir, ['run', '--dry-run', ...args])
      assert.equal(r.code, 2, `${args.join(' ')}: ${r.stdout}${r.stderr}`)
      assert.match(r.stderr, /reads environment\.traits\.stak, which no environment defines/)
    }
    const fits = await project('where-trait-excluded', {
      ...config,
      'evals/w.eval.ts': `${env}export default defineEval({
  cases: [{ key: 'next' }, { key: 'vite' }],
  environment: [next, vite],
  where: ({ case: c, environment }) => environment.traits.stack === c.key,
  task: async () => {},
})
`,
    })
    const excluded = async (args: string[]) => {
      const r = await runCli(fits.dir, ['run', '--dry-run', '--json', ...args])
      assert.equal(r.code, 0, r.stdout + r.stderr)
      const plan = JSON.parse(r.stdout) as {
        evals: Array<{
          name: string
          skip: string | null
          whereExcluded?: unknown
          cases?: Array<{ whereExcluded?: unknown }>
        }>
      }
      return plan.evals.map((e) => ({
        name: e.name,
        ran: e.skip === null,
        where: [e.whereExcluded, e.cases?.map((c) => c.whereExcluded)],
      }))
    }
    const skipped = await excluded(['--trait', 'stack=astro'])
    assert.deepEqual(
      skipped.map((e) => e.ran),
      [false],
      'the eval is skipped',
    )
    assert.deepEqual(
      skipped.map(({ name, where }) => [name, where]),
      (await excluded([])).map(({ name, where }) => [name, where]),
    )
  })

  test('REEVAL_SUITE picks a suite, as --suite does', async () => {
    const plan = await planJson({ dir: 'profiles', args: [], env: { REEVAL_SUITE: 'nightly' } })
    assert.deepEqual(plan.suite, { name: 'nightly', reason: 'REEVAL_SUITE' })
  })

  test("each cell's gateway is in the JSON plan when the config lists one", async () => {
    const plan = await planJson({ dir: 'gateway', args: [] })
    for (const e of plan.evals) {
      assert.deepEqual(e.cells[0]?.gateway, { name: 'direct', skipped: [] }, e.name)
    }
    const unset = await planJson({ dir: 'gateway', args: ['--config', 'reeval.default.config.ts'] })
    assert.equal(unset.evals.find((e) => e.name === 'greets')?.cells[0]?.gateway, undefined)
    const vercel = await planJson({ dir: 'gateway', args: ['--config', 'reeval.vercel.config.ts'] })
    const cells = vercel.evals.find((e) => e.name === 'greets')?.cells ?? []
    assert.deepEqual(
      cells.map((c) => [c.harness, c.gateway]),
      [
        ['claude-code:claude-sonnet-5-5', { name: 'vercel', skipped: [] }],
        ['codex:gpt-5.4-mini', { name: 'vercel', skipped: [] }],
        [
          'cursor:composer-2.5',
          {
            name: 'direct',
            skipped: [{ gateway: 'vercel', why: "Cursor's agent only calls Cursor's own API" }],
          },
        ],
        ['goose:gemini-3.8-flash', { name: 'vercel', skipped: [] }],
        ['pi:gemini-3.8-flash', { name: 'vercel', skipped: [] }],
        ['pi:claude-haiku-4.5', { name: 'vercel', skipped: [] }],
        ['grok-build:grok-4.6', { name: 'vercel', skipped: [] }],
      ],
    )
  })

  for (const [format, loose, off] of [
    ['ts', '[vercel()]', '[vercel(), direct({ enabled: false })]'],
    ['yaml', '[vercel]', '[vercel, { direct: { enabled: false } }]'],
  ] as const) {
    test(`with direct() off in ${format}, a cell no listed gateway serves exits 2 at plan time`, async () => {
      const files = (gateway: string) => ({
        ...(format === 'ts'
          ? {
              'reeval.config.ts': `import { defineConfig } from 'reeval'
import { direct, vercel } from 'reeval/gateway'
import { cursor } from 'reeval/agent'
export default defineConfig({ agents: cursor({ model: 'composer-2.5' }), gateway: ${gateway} })
`,
            }
          : {
              'reeval.yaml': `agents: { harness: cursor, model: composer-2.5 }
gateway: ${gateway}
`,
            }),
        'evals/g.eval.ts': `import { defineEval } from 'reeval'
export default defineEval({ task: async () => {} })
`,
      })
      const fallback = await project(`gateway-fallback-${format}`, files(loose))
      const planned = await runCli(fallback.dir, ['run', '--dry-run'])
      assert.equal(planned.code, 0, planned.stdout + planned.stderr)
      assert.match(
        planned.stdout,
        /^ {2}ℹ {2}Hint: {4}gateway: cursor:composer-2\.5 falls back to direct \(vercel can't serve it: Cursor's agent only calls Cursor's own API\)/m,
      )
      const strict = await project(`gateway-strict-${format}`, files(off))
      for (const args of [['run', '--dry-run'], ['run']]) {
        const r = await runCli(strict.dir, args)
        assert.equal(r.code, 2, r.stdout + r.stderr)
        assert.match(
          r.stderr,
          /on cursor:composer-2\.5: no gateway in the list can serve it \(vercel: Cursor's agent only calls Cursor's own API\)\. Drop direct\(\{ enabled: false \}\) from gateway to fall back to Cursor's own key\./,
        )
      }
      assert.deepEqual(readdirSync(strict.dir).includes('.reeval'), false, 'nothing ran')
    })
  }

  test("a Cursor effort or params its model catalog doesn't list exits 2 at plan time, naming the cell", async () => {
    const p = await fixture('plan/default-effort')
    cursorCatalog(p.dir)
    const offline = stubbedCatalog(p.dir)
    for (const args of [['run', '--dry-run'], ['run']]) {
      const r = await runCli(p.dir, [...args, '--config', 'reeval.refused.config.ts'], {
        env: { ...CURSOR_CATALOG, ...offline.env },
      })
      assert.equal(r.code, 2, r.stdout + r.stderr)
      assert.match(
        r.stderr,
        /eval e on cursor:composer-2\.5\[effort=medium\]: Cursor's model catalog lists no effort for composer-2\.5 \(it takes fast \('false', 'true'\)\), so drop cursor\(\{ effort: 'medium' \}\); Fast is params\.fast, not effort/,
      )
    }
    assert.deepEqual(readdirSync(p.dir).includes('.reeval'), false, 'nothing ran')
    assert.deepEqual(
      offline.reads(),
      [CATALOG_READ, CATALOG_READ],
      'the cached refusal read it again',
    )
  })

  test('a Cursor model its cached catalog lacks is checked against a fresh read', async () => {
    const p = await project('cursor-stale-catalog', {
      'reeval.config.ts': `import { defineConfig } from 'reeval'
import { cursor } from 'reeval/agent'
export default defineConfig({ agents: cursor({ model: 'gpt-5.6-luna' }) })
`,
      'evals/e.eval.ts': `import { defineEval } from 'reeval'
export default defineEval({ task: async () => {} })
`,
    })
    cursorCatalog(p.dir, CURSOR_MODELS.slice(0, 1))
    const offline = stubbedCatalog(p.dir)
    const r = await runCli(p.dir, ['run', '--dry-run', '--json'], {
      env: { ...CURSOR_CATALOG, ...NO_DOCKER, REEVAL_PRICES: 'none', ...offline.env },
    })
    assert.equal(r.code, 0, r.stdout + r.stderr)
    assert.equal(JSON.parse(r.stdout).evals[0].cells[0].effort, 'medium')
    assert.deepEqual(offline.reads(), [CATALOG_READ])
  })

  test('a gateway reeval does not know exits 2 at plan time, naming the ones it does', async () => {
    const p = await project('gateway-unknown', {
      'reeval.config.ts': `import { defineConfig } from 'reeval'
import { fakeAgent } from 'reeval/agent'
export default defineConfig({ agents: fakeAgent(), gateway: [{ kind: 'vercell' }] })
`,
      'evals/g.eval.ts': `import { defineEval } from 'reeval'
export default defineEval({ task: async () => {} })
`,
    })
    for (const args of [['run', '--dry-run'], ['run']]) {
      const r = await runCli(p.dir, args)
      assert.equal(r.code, 2, r.stdout + r.stderr)
      assert.match(
        r.stderr,
        /gateway\[0\] in reeval\.config\.ts is "vercell", which isn't a gateway reeval knows: 'direct' or 'vercel' or 'openrouter' or 'vertex'\. Did you mean 'vercel'\?/,
      )
    }
    assert.deepEqual(readdirSync(p.dir).includes('.reeval'), false, 'nothing ran')
  })

  test("an AI_GATEWAY_BASE_URL the key can't go to exits 2 at plan time, for a harness or the judge on vercel()", async () => {
    const configs = {
      harness: `import { defineConfig } from 'reeval'
import { vercel } from 'reeval/gateway'
import { codex } from 'reeval/agent'
export default defineConfig({ agents: codex({ model: 'gpt-5.4-mini' }), gateway: [vercel()] })
`,
      judge: `import { defineConfig } from 'reeval'
import { vercel } from 'reeval/gateway'
import { fakeAgent } from 'reeval/agent'
export default defineConfig({
  agents: fakeAgent(),
  gateway: [vercel()],
  judge: { model: 'anthropic/claude-haiku-4.5' },
})
`,
    }
    for (const [name, config] of Object.entries(configs)) {
      const p = await project(`gateway-base-url-${name}`, {
        'reeval.config.ts': config,
        'evals/g.eval.ts': `import { defineEval } from 'reeval'
export default defineEval({ task: async () => {} })
`,
      })
      const r = await runCli(p.dir, ['run', '--dry-run'], {
        env: { AI_GATEWAY_BASE_URL: 'http://gw.example', DOCKER_HOST: NO_DOCKER.DOCKER_HOST },
      })
      assert.equal(r.code, 2, r.stdout + r.stderr)
      assert.match(
        r.stderr,
        /AI_GATEWAY_BASE_URL \("http:\/\/gw\.example"\) isn't https:\/\/, and reeval sends the key only over HTTPS\. Set AI_GATEWAY_BASE_URL to an https:\/\/ URL/,
        name,
      )
      assert.doesNotMatch(r.stdout, /at http:/, name)
    }
  })

  test('a judge model no listed gateway serves exits 2 at plan time, naming the one that would', async () => {
    const p = await project('gateway-judge', {
      'reeval.config.ts': `import { defineConfig } from 'reeval'
import { direct } from 'reeval/gateway'
import { fakeAgent } from 'reeval/agent'
export default defineConfig({
  agents: fakeAgent(),
  gateway: [direct()],
  judge: { model: 'mistral/large' },
})
`,
      'evals/g.eval.ts': `import { defineEval } from 'reeval'
export default defineEval({ task: async () => {} })
`,
    })
    const r = await runCli(p.dir, ['run', '--dry-run'])
    assert.equal(r.code, 2, r.stdout + r.stderr)
    assert.match(
      r.stderr,
      /evals\/g\.eval\.ts: evals\/g\.eval\.ts: the judge model "mistral\/large": no gateway in the list can serve it \(direct: .*\)\. Add vercel\(\) to gateway\./,
    )
  })

  test("an unlinked project's cloud: true exits 2 naming reeval link, a tart() plan too", async () => {
    const p = await fixture('plan/cloud')
    for (const args of [
      ['run', '--dry-run', 'evals/mac.eval.ts'],
      ['run', 'evals/mac.eval.ts'],
      ['run', '--dry-run', 'evals/a.eval.ts'],
    ]) {
      const r = await runCli(p.dir, args)
      assert.equal(r.code, 2, `${args.join(' ')}\n${r.stdout}${r.stderr}`)
      assert.match(
        r.stderr,
        /this project isn't linked: run reeval link --org <org> --project <project> to link it, or pass --local to run here/,
      )
    }
    for (const args of [
      ['run', '--dry-run', '--local', 'evals/mac.eval.ts'],
      ['run', '--dry-run', '--local', 'evals/a.eval.ts'],
    ]) {
      const r = await runCli(p.dir, args)
      assert.equal(r.code, 0, `${args.join(' ')}\n${r.stdout}${r.stderr}`)
    }
  })

  test('an egress policy the sandbox cannot enforce exits 2 at plan time', async () => {
    const p = await fixture('plan/egress')
    const env = { REEVAL_EGRESS_FAKE: '1' }
    for (const args of [['run', '--dry-run', '--json'], ['run']].map((a) => [
      ...a,
      'evals/the-config-policy.eval.ts',
    ])) {
      const r = await runCli(p.dir, args, { env })
      assert.equal(r.code, 2, r.stdout + r.stderr)
      assert.equal(r.stdout, '', args.join(' '))
      assert.match(
        r.stderr,
        /runs under egress \{ allow: \['config\.example\.com'\] \}, which needs a host allowlist \(config\.example\.com\), but the fake sandbox enforces no egress policy \(its commands run on the host\)\. Run it in docker\(\), or set egress: 'allow-all'\./,
      )
    }
    assert.deepEqual(readdirSync(p.dir).includes('.reeval'), false, 'nothing ran')
  })

  test('phased egress side by side on rootless Podman warns at plan time', async () => {
    const p = await project('plan-podman-phases', {
      'reeval.config.ts': `import { defineConfig, defineEnvironment } from 'reeval'
import { fakeAgent } from 'reeval/agent'
import { podman } from 'reeval/sandbox'
export default defineConfig({
  agents: fakeAgent(),
  environment: defineEnvironment('p', { sandbox: podman() }),
})
`,
      'evals/phased.eval.ts': `import { defineEval, defineEnvironment } from 'reeval'
import { podman } from 'reeval/sandbox'
const p = defineEnvironment('p', { sandbox: podman() })
export default defineEval({
  environment: p,
  egress: { setup: 'allow-all', agent: 'deny-all' },
  task: async () => {},
})
`,
      'evals/one-policy.eval.ts': `import { defineEval, defineEnvironment } from 'reeval'
import { podman } from 'reeval/sandbox'
const p = defineEnvironment('p', { sandbox: podman() })
export default defineEval({ environment: p, egress: 'deny-all', task: async () => {} })
`,
      // A podman CLI that answers only whether it runs rootless.
      'bin/podman': `#!/bin/sh\n[ "$1 $3" = "info {{json .Host.Security.Rootless}}" ] && echo true && exit 0\nexit 1\n`,
    })
    chmodSync(join(p.dir, 'bin/podman'), 0o755)
    const env = { PATH: `${join(p.dir, 'bin')}${delimiter}${process.env.PATH}` }
    const r = await runCli(p.dir, ['run', '--dry-run', '--concurrency', '2'], { env })
    assert.equal(r.code, 0, r.stdout + r.stderr)
    assert.match(
      r.stdout,
      /Warning: phased egress on rootless Podman: at the switch to the agent's policy a trial's container leaves Podman's bridge network, .* Under it: phased\. Run with --concurrency 1/,
    )
    // Twin: one at a time, nothing runs beside the switch.
    const alone = await runCli(p.dir, ['run', '--dry-run', '--concurrency', '1'], { env })
    assert.equal(alone.code, 0, alone.stdout + alone.stderr)
    assert.doesNotMatch(alone.stdout, /rootless Podman/)
  })

  test("OpenCode on a provider direct() can't broker exits 2 at plan time, naming it and why", async () => {
    for (const [where, model, refusal, env] of [
      [
        'config',
        'google-vertex/gemini-3.8-flash',
        /on opencode:gemini-3\.8-flash: no gateway in the list can serve it \(direct: reeval can't run OpenCode on Vertex \(google-vertex\): it takes a service account \(Vertex refuses API keys for most models\), not a key in a header, so the gateway can't keep its key out of the sandbox/,
      ],
      [
        'config',
        'amazon-bedrock/global.anthropic.claude-haiku-4-5',
        /\(direct: AWS_REGION is "evil\.example\.com\/x", which isn't one Amazon Bedrock \(amazon-bedrock\) takes: OpenCode builds its API's host from it, so it must match/,
        { AWS_REGION: 'evil.example.com/x' },
      ],
      [
        'eval',
        'lmstudio/qwen3-coder',
        /\(direct: reeval can't run OpenCode on LMStudio \(lmstudio\): it runs on your machine, and the sandbox can't reach the host's localhost/,
      ],
      [
        'eval',
        'gemini-3.8-flash',
        /opencode\(\): an OpenCode model id names its provider, <provider>\/<model>/,
      ],
    ] as const) {
      const harness = `opencode({ model: '${model}' })`
      const p = await project(`refused-${where}-${model.split('/')[0]}${env ? '-env' : ''}`, {
        'reeval.config.ts': `import { defineConfig } from 'reeval'
import { cursor, opencode } from 'reeval/agent'
export default defineConfig({
  agents: ${where === 'config' ? harness : "cursor({ model: 'composer-2.5' })"},
})
`,
        'evals/r.eval.ts': `import { defineEval } from 'reeval'
import { opencode } from 'reeval/agent'
export default defineEval({${where === 'eval' ? ` agents: ${harness},` : ''} task: async () => {} })
`,
      })
      const r = await runCli(p.dir, ['run', '--dry-run'], { env: env ?? {} })
      assert.equal(r.code, 2, r.stdout + r.stderr)
      assert.match(r.stderr, refusal)
      assert.deepEqual(readdirSync(p.dir).includes('.reeval'), false, 'nothing ran')
    }
  })

  test("pi or Goose on a provider they don't run direct, or on Vertex AI with another provider's model, exits 2 at plan time", async () => {
    for (const [factory, model, gateway, refusal] of [
      [
        'pi',
        'amazon-bedrock/anthropic.claude-haiku-4-5',
        'direct',
        /on pi:anthropic\.claude-haiku-4-5: no gateway in the list can serve it \(direct: pi's amazon-bedrock provider can't run here: it signs its requests with AWS credentials, not a key in a header, so not amazon-bedrock\/anthropic\.claude-haiku-4-5/,
      ],
      [
        'pi',
        'nope/m',
        'direct',
        /\(direct: pi has no provider "nope" that reads a key, so not nope\/m/,
      ],
      [
        'goose',
        'mistral/devstral-2',
        'direct',
        /\(direct: reeval runs Goose on its own key for its google, anthropic, openai, xai providers, so not mistral\/devstral-2/,
      ],
      [
        'pi',
        'anthropic/claude-haiku-4-5',
        'vertex',
        /pins gateway 'vertex', which can't serve it \(pi reaches Vertex AI only on its google-vertex provider, whose catalog has Google's models only, not "anthropic\/claude-haiku-4-5"/,
      ],
      [
        'goose',
        'anthropic/claude-haiku-4-5',
        'vertex',
        /pins gateway 'vertex', which can't serve it \(Goose's gcp_vertex_ai provider calls a claude-\* model on Anthropic's API on Vertex AI, which reeval doesn't route for Goose yet/,
      ],
    ] as const) {
      const p = await project(`refused-${factory}-${model.split('/')[0]}`, {
        'reeval.config.ts': `import { defineConfig } from 'reeval'
import { vercel, vertex, direct } from 'reeval/gateway'
import { ${factory} } from 'reeval/agent'
export default defineConfig({
  gateway: ${gateway === 'direct' ? '[direct()]' : "[direct(), vercel(), vertex({ project: 'p', location: 'global' })]"},
  agents: ${factory}({ model: '${model}'${gateway === 'direct' ? '' : `, gateway: '${gateway}'`} }),
})
`,
        'evals/r.eval.ts': `import { defineEval } from 'reeval'
export default defineEval({ task: async () => {} })
`,
      })
      const r = await runCli(p.dir, ['run', '--dry-run'], {
        env: { AI_GATEWAY_API_KEY: 'k', GOOGLE_CLOUD_PROJECT: '' },
      })
      assert.equal(r.code, 2, r.stdout + r.stderr)
      assert.match(r.stderr, refusal)
    }
  })

  test('an mcp.sse server on OpenCode, Goose, pi, Codex or fx exits 2 at plan time, naming the eval and the server', async () => {
    for (const [factory, model, refusal] of [
      [
        'opencode',
        'google/gemini-3.8-flash',
        /evals\/streams\.eval\.ts on opencode:gemini-3\.8-flash: OpenCode has no SSE MCP transport, so it can't use the events server \(mcp\.sse\): use mcp\.http or mcp\.stdio/,
      ],
      [
        'goose',
        'google/gemini-3.8-flash',
        /evals\/streams\.eval\.ts on goose:gemini-3\.8-flash: Goose has no SSE MCP transport, so it can't use the events server \(mcp\.sse\): use mcp\.http or mcp\.stdio/,
      ],
      [
        'pi',
        'google/gemini-3.8-flash',
        /evals\/streams\.eval\.ts on pi:gemini-3\.8-flash: pi has no SSE MCP transport, so it can't use the events server \(mcp\.sse\): use mcp\.http or mcp\.stdio/,
      ],
      [
        'codex',
        'gpt-5.4-mini',
        /evals\/streams\.eval\.ts on codex:gpt-5\.4-mini: Codex has no SSE MCP transport, so it can't use the events server \(mcp\.sse\): use mcp\.http or mcp\.stdio/,
      ],
      [
        'fx',
        'gpt-4.1-mini',
        /evals\/streams\.eval\.ts on fx:gpt-4\.1-mini: fx has no SSE MCP transport, so it can't use the events server \(mcp\.sse\): use mcp\.http or mcp\.stdio/,
      ],
    ] as const) {
      const p = await project(`sse-${factory}`, {
        'reeval.config.ts': `import { defineConfig } from 'reeval'
import { cursor, ${factory} } from 'reeval/agent'
export default defineConfig({
  agents: [cursor({ model: 'composer-2.5' }), ${factory}({ model: '${model}' })],
})
`,
        'evals/streams.eval.ts': `import { defineEval, defineEnvironment } from 'reeval'
const events = defineEnvironment('events', ({ mcp }) => ({ mcp: { events: mcp.sse('https://events.example.com/sse') } }))
export default defineEval({ environment: events, task: async () => {} })
`,
      })
      for (const args of [
        ['run', '--dry-run'],
        ['run', '--dry-run', '--json'],
      ]) {
        const r = await runCli(p.dir, args)
        assert.equal(r.code, 2, r.stdout + r.stderr)
        assert.equal(r.stdout, '', args.join(' '))
        assert.match(r.stderr, refusal)
      }
    }
  })

  test('an MCP value OpenCode would substitute exits 2 at plan time on OpenCode only, naming the server and field', async () => {
    const evals = `import { defineEval, defineEnvironment } from 'reeval'
const docs = defineEnvironment('docs', ({ mcp }) => ({
  mcp: { docs: mcp.stdio('node', ['srv.js', '{file:/tmp/tok.txt}'], { env: { GREETING: 'Hello {env:USER}' } }) },
}))
export default defineEval({ environment: docs, task: async () => {} })
`
    const refused = await project('opencode-substitution', {
      'reeval.config.ts': `import { defineConfig } from 'reeval'
import { cursor, opencode } from 'reeval/agent'
export default defineConfig({
  agents: [cursor({ model: 'composer-2.5' }), opencode({ model: 'google/gemini-3.8-flash' })],
})
`,
      'evals/reads-docs.eval.ts': evals,
    })
    const r = await runCli(refused.dir, ['run', '--dry-run'])
    assert.equal(r.code, 2, r.stdout + r.stderr)
    assert.match(
      r.stderr,
      /evals\/reads-docs\.eval\.ts on opencode:gemini-3\.8-flash: OpenCode substitutes \{env:…\} and \{file:…\} anywhere in its config, with no escape, so the docs server wouldn't get mcp\.docs\.args\[1\] as written/,
    )
    const elsewhere = await project('opencode-substitution-elsewhere', {
      'reeval.config.ts': `import { defineConfig } from 'reeval'
import { cursor } from 'reeval/agent'
export default defineConfig({ agents: cursor({ model: 'composer-2.5' }) })
`,
      'evals/reads-docs.eval.ts': evals,
    })
    const ok = await runCli(elsewhere.dir, ['run', '--dry-run'])
    assert.equal(ok.code, 0, ok.stdout + ok.stderr)
  })

  test('pi and Goose take stdio and http MCP servers; pi exits 2 on a server name it would skip', async () => {
    const config = (factory: string) => `import { defineConfig } from 'reeval'
import { ${factory} } from 'reeval/agent'
export default defineConfig({ agents: ${factory}({ model: 'google/gemini-3.8-flash' }) })
`
    const evals = (local: string) => `import { defineEval, defineEnvironment } from 'reeval'
const tools = defineEnvironment('tools', ({ mcp }) => ({
  mcp: { '${local}': mcp.stdio('node', ['server.mjs']), remote: mcp.http('https://mcp.example.com/mcp') },
}))
export default defineEval({ environment: tools, task: async () => {} })
`
    for (const factory of ['pi', 'goose']) {
      const p = await project(`mcp-${factory}`, {
        'reeval.config.ts': config(factory),
        'evals/uses-tools.eval.ts': evals('local'),
      })
      const planned = await runCli(p.dir, ['run', '--dry-run'])
      assert.equal(planned.code, 0, `${factory}: ${planned.stdout}${planned.stderr}`)
    }
    // The twin: the same servers, one named with a dot, which pi would skip.
    const dotted = await project('mcp-pi-dotted', {
      'reeval.config.ts': config('pi'),
      'evals/uses-tools.eval.ts': evals('my.local'),
    })
    const refused = await runCli(dotted.dir, ['run', '--dry-run'])
    assert.equal(refused.code, 2, refused.stdout + refused.stderr)
    assert.match(
      refused.stderr,
      /evals\/uses-tools\.eval\.ts on pi:gemini-3\.8-flash: pi takes MCP server names of letters, digits, "_" and "-" only, so it can't use the my\.local server: rename it/,
    )
  })

  test("Claude Code and Grok Build refuse a plugin's rules, and a plugin MCP server's host secret", async () => {
    const plugin = {
      'plugins/review/.claude-plugin/plugin.json': '{ "name": "review" }',
      'plugins/review/skills/lint/SKILL.md': '---\nname: lint\ndescription: Lints.\n---\n\nLint.\n',
      'plugins/review/rules/style.md': 'Write small functions.\n',
      'plugins/review/.mcp.json': JSON.stringify({
        mcpServers: { docs: { command: 'docs-server', env: { DOCS_TOKEN: `${'$'}{DOCS_TOKEN}` } } },
      }),
    }
    for (const [factory, model, id, name] of [
      ['claudeCode', 'claude-sonnet-5', 'claude-code', 'Claude Code'],
      ['grokBuild', 'grok-4.6', 'grok-build', 'Grok Build'],
    ] as const) {
      for (const [label, only, refusal] of [
        [
          'rules',
          '',
          `${name} can't load the review plugin's rules \\(rules/\\): use only: \\['skills', 'mcp'\\], or leave the plugin out of this cell`,
        ],
        [
          'secret',
          "{ only: ['skills', 'mcp'] }",
          `${name} loads the review plugin's MCP server "docs" itself, so reeval can't give it DOCS_TOKEN from the host: use only: \\['skills'\\] and declare the server in mcp, where reeval fills it in`,
        ],
      ] as const) {
        const p = await project(`plugin-namespaced-${factory}-${label}`, {
          'reeval.config.ts': `import { defineConfig } from 'reeval'
import { ${factory} } from 'reeval/agent'
export default defineConfig({ agents: ${factory}({ model: '${model}' }) })
`,
          'evals/reviews.eval.ts': `import { defineEval, defineEnvironment } from 'reeval'
const review = defineEnvironment('review', ({ plugin }) => ({ plugins: [plugin.local('../plugins/review'${only ? `, ${only}` : ''})] }))
export default defineEval({ environment: review, task: async () => {} })
`,
          ...plugin,
        })
        const r = await runCli(p.dir, ['run', '--dry-run'])
        assert.equal(r.code, 2, `${factory} ${label}: ${r.stdout}${r.stderr}`)
        assert.match(
          r.stderr,
          new RegExp(`evals\\/reviews\\.eval\\.ts on ${id}:[^:]+: ${refusal}`),
          `${factory} ${label}`,
        )
      }
    }
  })

  test("Codex refuses a plugin's hooks and its apps; Goose a plugin's hooks", async () => {
    const plugin = {
      'plugins/review/.claude-plugin/plugin.json': '{ "name": "review" }',
      'plugins/review/skills/lint/SKILL.md': '---\nname: lint\ndescription: Lints.\n---\n\nLint.\n',
      'plugins/review/hooks/hooks.json': JSON.stringify({
        hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'true' }] }] },
      }),
      'plugins/chat/.claude-plugin/plugin.json': '{ "name": "chat" }',
      'plugins/chat/skills/lint/SKILL.md': '---\nname: lint\ndescription: Lints.\n---\n\nLint.\n',
      'plugins/chat/.app.json': '{ "apps": {} }',
    }
    for (const [factory, model, name, dir, refusal] of [
      [
        'codex',
        'gpt-5.4-mini',
        'Codex',
        'review',
        "Codex can't load the review plugin's hooks \\(hooks/hooks.json\\): use only: \\['skills'\\], or leave the plugin out of this cell",
      ],
      [
        'codex',
        'gpt-5.4-mini',
        'Codex',
        'chat',
        "Codex can't load the chat plugin's apps: they need a ChatGPT login",
      ],
      [
        'goose',
        'google/gemini-3.8-flash',
        'Goose',
        'review',
        "Goose can't load the review plugin's hooks \\(hooks/hooks.json\\): use only: \\['skills'\\], or leave the plugin out of this cell",
      ],
    ] as const) {
      const p = await project(`plugin-${factory}-${dir}`, {
        'reeval.config.ts': `import { defineConfig } from 'reeval'
import { ${factory} } from 'reeval/agent'
export default defineConfig({ agents: ${factory}({ model: '${model}' }) })
`,
        'evals/reviews.eval.ts': `import { defineEval, defineEnvironment } from 'reeval'
const review = defineEnvironment('review', ({ plugin }) => ({ plugins: [plugin.local('../plugins/${dir}')] }))
export default defineEval({ environment: review, task: async () => {} })
`,
        ...plugin,
      })
      const r = await runCli(p.dir, ['run', '--dry-run'])
      assert.equal(r.code, 2, `${name} ${dir}: ${r.stdout}${r.stderr}`)
      assert.match(
        r.stderr,
        new RegExp(`evals\\/reviews\\.eval\\.ts on ${factory}:[^:]+: ${refusal}`),
      )
    }
  })

  test("Grok Build and Codex refuse a plugin MCP server named like one in mcp; Claude Code's namespaced name plans", async () => {
    for (const [factory, model, refused] of [
      ['grokBuild', 'grok-4.6', 'grok-build:[^:]+: Grok Build'],
      ['codex', 'gpt-5.4-mini', 'codex:[^:]+: Codex'],
      ['claudeCode', 'claude-sonnet-5', undefined],
    ] as const) {
      const p = await project(`plugin-server-name-${factory}`, {
        'reeval.config.ts': `import { defineConfig } from 'reeval'
import { ${factory} } from 'reeval/agent'
export default defineConfig({ agents: ${factory}({ model: '${model}' }) })
`,
        'evals/reviews.eval.ts': `import { defineEval, defineEnvironment } from 'reeval'
const review = defineEnvironment('review', ({ plugin, mcp }) => ({
  mcp: { docs: mcp.stdio('docs-server') },
  plugins: [plugin.local('../plugins/review')],
}))
export default defineEval({ environment: review, task: async () => {} })
`,
        'plugins/review/.claude-plugin/plugin.json': '{ "name": "review" }',
        'plugins/review/.mcp.json': JSON.stringify({
          mcpServers: { docs: { command: 'docs-server' } },
        }),
      })
      const r = await runCli(p.dir, ['run', '--dry-run'])
      if (!refused) {
        assert.equal(r.code, 0, `${factory}: ${r.stdout}${r.stderr}`)
        continue
      }
      assert.equal(r.code, 2, `${factory}: ${r.stdout}${r.stderr}`)
      assert.match(
        r.stderr,
        new RegExp(
          `evals\\/reviews\\.eval\\.ts on ${refused} names the review plugin's MCP server "docs" by its own name, as it does mcp\\.docs, and keeps only one: rename one, or leave mcp out of the plugin with only`,
        ),
      )
    }
  })

  test("Goose refuses a plugin MCP server it keys like one in mcp; Claude Code's namespaced name plans", async () => {
    for (const [factory, model, refused] of [
      ['goose', 'google/gemini-3.8-flash', true],
      ['claudeCode', 'claude-sonnet-5', false],
    ] as const) {
      const p = await project(`plugin-server-key-${factory}`, {
        'reeval.config.ts': `import { defineConfig } from 'reeval'
import { ${factory} } from 'reeval/agent'
export default defineConfig({ agents: ${factory}({ model: '${model}' }) })
`,
        'evals/reviews.eval.ts': `import { defineEval, defineEnvironment } from 'reeval'
const review = defineEnvironment('review', ({ plugin, mcp }) => ({
  mcp: { review_docs: mcp.stdio('docs-server') },
  plugins: [plugin.local('../plugins/review')],
}))
export default defineEval({ environment: review, task: async () => {} })
`,
        'plugins/review/.claude-plugin/plugin.json': '{ "name": "review" }',
        'plugins/review/.mcp.json': JSON.stringify({
          mcpServers: { docs: { command: 'docs-server' } },
        }),
      })
      const r = await runCli(p.dir, ['run', '--dry-run'])
      if (!refused) {
        assert.equal(r.code, 0, `${factory}: ${r.stdout}${r.stderr}`)
        continue
      }
      assert.equal(r.code, 2, `${factory}: ${r.stdout}${r.stderr}`)
      assert.match(
        r.stderr,
        /evals\/reviews\.eval\.ts on goose:[^:]+: Goose keys the review_docs and review:docs MCP servers both as review_docs, and keeps only one: rename one/,
      )
    }
  })

  test('OpenCode, pi and fx refuse the plugin parts they have no place for, and pi a plugin server named like one in mcp', async () => {
    const files = {
      'plugins/review/.claude-plugin/plugin.json': '{ "name": "review" }',
      'plugins/review/skills/lint/SKILL.md': '---\nname: lint\ndescription: Lints.\n---\n\nLint.\n',
      'plugins/review/agents/reviewer.md': 'Review.\n',
      'plugins/review/commands/ship.md': 'Ship.\n',
      'plugins/review/rules/style.md': 'Write small functions.\n',
      'plugins/review/.mcp.json': JSON.stringify({ mcpServers: { docs: { command: 'docs' } } }),
    }
    for (const [i, [factory, model, environment, refusal]] of (
      [
        [
          'opencode',
          'google/gemini-3.8-flash',
          "{ plugins: [plugin.local('../plugins/review')] }",
          "OpenCode can't load the review plugin's rules \\(rules/\\): use only: \\['skills', 'agents', 'commands', 'mcp'\\], or leave the plugin out of this cell",
        ],
        [
          'pi',
          'google/gemini-3.8-flash',
          "{ plugins: [plugin.local('../plugins/review')] }",
          "pi can't load the review plugin's agents \\(agents/\\) and rules \\(rules/\\): use only: \\['skills', 'commands', 'mcp'\\], or leave the plugin out of this cell",
        ],
        [
          'fx',
          'gpt-4.1',
          "{ plugins: [plugin.local('../plugins/review')] }",
          "fx can't load the review plugin's agents \\(agents/\\) and commands \\(commands/\\) and rules \\(rules/\\): use only: \\['skills', 'mcp'\\], or leave the plugin out of this cell",
        ],
        [
          'pi',
          'google/gemini-3.8-flash',
          "{ mcp: { review_docs: mcp.stdio('docs') }, plugins: [plugin.local('../plugins/review', { only: ['mcp'] })] }",
          'pi names the review:docs MCP server review_docs, as it does the review_docs server, and keeps only one: rename one',
        ],
      ] as const
    ).entries()) {
      const p = await project(`plugin-unpacked-${i}-${factory}`, {
        'reeval.config.ts': `import { defineConfig } from 'reeval'
import { ${factory} } from 'reeval/agent'
export default defineConfig({ agents: ${factory}({ model: '${model}' }) })
`,
        'evals/reviews.eval.ts': `import { defineEval, defineEnvironment } from 'reeval'
const review = defineEnvironment('review', ({ mcp, plugin }) => (${environment}))
export default defineEval({ environment: review, task: async () => {} })
`,
        ...files,
      })
      const r = await runCli(p.dir, ['run', '--dry-run'])
      assert.equal(r.code, 2, `${factory}: ${r.stdout}${r.stderr}`)
      assert.equal(r.stdout, '', factory)
      assert.match(
        r.stderr,
        new RegExp(`evals\\/reviews\\.eval\\.ts on ${factory}:[^:]+: ${refusal}`),
        factory,
      )
    }
  })

  test('Cursor refuses a plugin item that clashes where it unpacks or places it, and a hook event it doesn’t run', async () => {
    const plugin = (name: string, files: Record<string, string>) =>
      Object.fromEntries([
        [`plugins/${name}/.claude-plugin/plugin.json`, `{ "name": "${name}" }`],
        ...Object.entries(files).map(([path, content]) => [`plugins/${name}/${path}`, content]),
      ])
    const skill = '---\nname: lint\ndescription: Lints.\n---\n\nLint.\n'
    for (const [label, files, environment, refusal] of [
      [
        'skill',
        { ...plugin('review', { 'skills/lint/SKILL.md': skill }), 'skills/lint/SKILL.md': skill },
        "{ skills: [skill.local('../skills/lint')], plugins: [plugin.local('../plugins/review')] }",
        `the review plugin's skill "lint" and skill\\.local\\('skills/lint'\\)'s "lint" would both be placed at ~/\\.agents/skills/lint: rename one, or narrow it with only or exclude`,
      ],
      [
        'subagent',
        {
          ...plugin('review', { 'agents/reviewer.md': 'Review.\n' }),
          ...plugin('audit', { 'agents/reviewer.md': 'Audit.\n' }),
        },
        "{ plugins: [plugin.local('../plugins/review'), plugin.local('../plugins/audit')] }",
        `the audit plugin's subagent "reviewer" and the review plugin's would both be placed at \\.cursor/agents/reviewer\\.md: rename one, or narrow one with only`,
      ],
      [
        'hook',
        plugin('review', {
          'commands/review.md': 'Review.\n',
          'hooks/hooks.json': JSON.stringify({
            hooks: { Notification: [{ hooks: [{ type: 'command', command: 'notify' }] }] },
          }),
        }),
        "{ plugins: [plugin.local('../plugins/review')] }",
        `Cursor can't run the review plugin's Notification hooks \\(hooks/hooks\\.json\\): it runs SessionStart, SessionEnd, UserPromptSubmit, PreToolUse, PostToolUse, SubagentStop, PreCompact, Stop hooks; use only: \\['commands'\\], or leave the plugin out of this cell`,
      ],
    ] as const) {
      const p = await project(`plugin-cursor-clash-${label}`, {
        'reeval.config.ts': `import { defineConfig } from 'reeval'
import { cursor } from 'reeval/agent'
export default defineConfig({ agents: cursor({ model: 'composer-2.5' }) })
`,
        'evals/reviews.eval.ts': `import { defineEval, defineEnvironment } from 'reeval'
const review = defineEnvironment('review', ({ plugin, skill }) => (${environment}))
export default defineEval({ environment: review, task: async () => {} })
`,
        ...files,
      })
      const r = await runCli(p.dir, ['run', '--dry-run'])
      assert.equal(r.code, 2, `${label}: ${r.stdout}${r.stderr}`)
      assert.equal(r.stdout, '', label)
      assert.match(
        r.stderr,
        new RegExp(`evals\\/reviews\\.eval\\.ts on cursor:[^:]+: ${refusal}`),
        label,
      )
      assert.deepEqual(readdirSync(p.dir).includes('.reeval'), false, `${label}: nothing ran`)
    }
  })

  test('a plugin the plan reads and refuses exits 2: no manifest, a build outside Docker, npx under deny-all', async () => {
    const config = `import { defineConfig } from 'reeval'
import { fakeAgent } from 'reeval/agent'
import { docker } from 'reeval/sandbox'
export default defineConfig({ agents: fakeAgent(), sandbox: docker({ from: 'node:22-bookworm' }) })
`
    for (const [label, call, files, options, refusal] of [
      [
        'no-manifest',
        "plugin.local('../plugins/bare')",
        { 'plugins/bare/skills/a/SKILL.md': '---\nname: a\ndescription: A.\n---\n' },
        undefined,
        /evals\/uses-it\.eval\.ts on fake: plugin\.local\('plugins\/bare'\) has no \.claude-plugin\/plugin\.json/,
      ],
      [
        'build',
        "plugin.local('../plugins/fetcher', { build: 'npm ci' })",
        {},
        ', sandbox: fakeSandbox()',
        /evals\/uses-it\.eval\.ts on fake: plugin "fetcher" has a build, which runs in a Docker image layer: use docker\(\)/,
      ],
      [
        'same-name',
        "plugin.local('../plugins/fetcher'), plugin.local('../plugins/fetcher-copy')",
        {
          'plugins/fetcher-copy/.claude-plugin/plugin.json': '{ "name": "fetcher" }',
          'plugins/fetcher-copy/agents/a.md': 'A.\n',
        },
        undefined,
        /evals\/uses-it\.eval\.ts on fake: environment env lists two plugins named "fetcher", plugin\.local\('plugins\/fetcher'\) and plugin\.local\('plugins\/fetcher-copy'\): rename one, or leave one out/,
      ],
      [
        'npx',
        "plugin.local('../plugins/fetcher')",
        {},
        ", egress: 'deny-all'",
        /the fetcher plugin's MCP server "search" runs npx, which fetches from registry\.npmjs\.org at start: add a build that installs it, or allow the host in egress/,
      ],
    ] as const) {
      const p = await project(`plugin-plan-${label}`, {
        'reeval.config.ts': config,
        'evals/uses-it.eval.ts': `import { defineEval, defineEnvironment } from 'reeval'
import { fakeSandbox } from 'reeval/sandbox'
const env = defineEnvironment('env', ({ plugin }) => ({ plugins: [${call}] }))
export default defineEval({ environment: env${options ?? ''}, task: async () => {} })
`,
        'plugins/fetcher/.claude-plugin/plugin.json': JSON.stringify({
          name: 'fetcher',
          mcpServers: { search: { command: 'npx', args: ['-y', '@acme/search-mcp@1.0.0'] } },
        }),
        ...files,
      })
      const r = await runCli(p.dir, ['run', '--dry-run'])
      assert.equal(r.code, 2, `${label}: ${r.stdout}${r.stderr}`)
      assert.match(r.stderr, refusal, label)
    }
  })

  test('the text plan names each restricted policy and its automatic hosts', async () => {
    const p = await fixture('plan/egress')
    const r = await runCli(p.dir, [
      'run',
      '--dry-run',
      'secret-and-mcp-hosts-are-allowed',
      'hosts-the-policy-lists-are-not-repeated',
    ])
    assert.equal(r.code, 0, r.stdout + r.stderr)
    assert.match(
      r.stdout,
      /^egress {2}services {2}deny-all\n {18}\+ auto: generativelanguage\.googleapis\.com, mcp\.example\.com, events\.example\.com$/m,
    )
    assert.match(
      r.stdout,
      /^egress {2}listed {4}allow api\.example\.com\n {18}\+ auto: uploads\.example\.com$/m,
    )
    assert.doesNotMatch(r.stdout, /egress: /, 'one policy per environment stays off the rows')
  })

  test("the text plan prints an environment's policy once, not on every row and harness", async () => {
    const p = await project('egress-once', {
      'reeval.config.ts': `import { defineConfig } from 'reeval'
import { claudeCode, cursor } from 'reeval/agent'
export default defineConfig({
  agents: [cursor({ model: 'composer-2.5' }), claudeCode({ model: 'claude-sonnet-5-5' })],
})
`,
      'evals/one.eval.ts': `import { defineEval, defineEnvironment } from 'reeval'
import { docker } from 'reeval/sandbox'
const lib = defineEnvironment('lib', {
  sandbox: docker(),
  egress: { allow: ['registry.npmjs.org', 'pypi.org'] },
})
export default defineEval({ environment: lib, trials: 1, task: async () => {} })
`,
      'evals/two.eval.ts': `import { defineEval, defineEnvironment } from 'reeval'
import { docker } from 'reeval/sandbox'
const lib = defineEnvironment('lib', {
  sandbox: docker(),
  egress: { allow: ['registry.npmjs.org', 'pypi.org'] },
})
export default defineEval({ environment: lib, trials: 1, task: async () => {} })
`,
      'evals/three.eval.ts': `import { defineEval, defineEnvironment } from 'reeval'
import { docker } from 'reeval/sandbox'
const lib = defineEnvironment('lib', {
  sandbox: docker(),
  egress: { allow: ['registry.npmjs.org', 'pypi.org'] },
})
export default defineEval({ environment: lib, trials: 1, task: async () => {} })
`,
      'evals/kept.eval.ts': `import { defineEval, defineEnvironment } from 'reeval'
import { docker } from 'reeval/sandbox'
const mixed = defineEnvironment('mixed', {
  sandbox: docker(),
  egress: { allow: ['example.com'] },
})
export default defineEval({ environment: mixed, trials: 1, task: async () => {} })
`,
      'evals/own.eval.ts': `import { defineEval, defineEnvironment } from 'reeval'
import { docker } from 'reeval/sandbox'
const mixed = defineEnvironment('mixed', {
  sandbox: docker(),
  egress: { allow: ['example.com'] },
})
export default defineEval({ environment: mixed, trials: 1, egress: 'deny-all', task: async () => {} })
`,
    })
    const r = await runCli(p.dir, ['run', '--dry-run'], { env: NO_DOCKER })
    assert.equal(r.code, 0, r.stdout + r.stderr)
    assert.equal(r.stdout.split('registry.npmjs.org, pypi.org').length - 1, 1, r.stdout)
    assert.match(r.stdout, /^egress {2}lib {4}allow registry\.npmjs\.org, pypi\.org$/m)
    assert.match(
      r.stdout,
      /^ {15}\+ auto on cursor:composer-2\.5: api2\.cursor\.sh, \*\.cursor\.sh$/m,
    )
    assert.doesNotMatch(r.stdout, /\bone\b .*egress/)
    assert.match(r.stdout, /^egress {2}mixed {2}set per eval \(see its notes\)$/m)
    assert.match(r.stdout, /\bkept\b.*egress: allow example\.com$/m)
    assert.match(r.stdout, /\bown\b.*egress: deny-all$/m)
  })

  test("a cell filter narrows each row's counts in the text plan, a variant keeping its baseline", async () => {
    const p = await fixture('plan/compare')
    const r = await runCli(p.dir, ['run', '--dry-run', 'variants/', '--cell', 'b/skilled/docker'])
    assert.equal(r.code, 0, r.stdout + r.stderr)
    assert.match(r.stdout, /2 evals · 4 cells · 12 trials/)
    const rows = r.stdout
      .split('\n')
      .filter((l) => /^variants\//.test(l))
      .map((l) => l.split(/\s{2,}/).slice(1, 5))
    assert.deepEqual(rows, [
      ['1', '1', '2', '4'],
      ['1', '1 of 2', '4', '8'],
    ])
  })

  test('a filter part that matches no file or eval id exits 2 and names it', async () => {
    const p = await fixture('plan/compare')
    const unknownName = await runCli(p.dir, ['run', '--dry-run', 'variants/', 'nosuchcell'])
    assert.equal(unknownName.code, 2, unknownName.stdout + unknownName.stderr)
    assert.equal(unknownName.stdout, '')
    assert.match(
      unknownName.stderr,
      /filter "nosuchcell" matches no eval file or eval id in evals\/\*\*\/\*\.eval\.ts/,
    )
    const unknownCell = await runCli(p.dir, ['run', '--dry-run', '--cell', 'nosuchcell'])
    assert.equal(unknownCell.code, 2, unknownCell.stdout + unknownCell.stderr)
    assert.match(unknownCell.stderr, /No evals matched/)
  })

  test('--json without --dry-run runs, and prints the suite result instead of the plan', async () => {
    const p = await project('plan-run-json', {
      'reeval.config.ts': fakeConfig(),
      'evals/hello.eval.ts': `import { defineEval } from 'reeval'
export default defineEval({ task: async (c) => { await c.send('hi') } })
`,
    })
    const r = await runCli(p.dir, ['run', '--json'])
    assert.equal(r.code, 0, r.stderr)
    const doc = JSON.parse(r.stdout)
    assert.equal(typeof doc.runId, 'string', r.stderr)
    assert.ok(Array.isArray(doc.files) && doc.tally !== undefined, 'a SuiteResult')
    assert.equal(doc.totals, undefined, 'not the plan document')
  })
})

/** The root warning `reeval run` prints for the privileges fixture's eval-level sandbox. */
const ROOT_LINE =
  '  ⚠  Warning: running as root in the sandbox: evals/installs-deps.eval.ts (docker({ root: true }))'

function assertRootWarning(output: string): void {
  assert.ok(output.split('\n').includes(ROOT_LINE), `no root warning in:\n${output}`)
}

describe('sandbox privilege warnings', { concurrency: CLIS }, () => {
  test('are structured in the JSON plan, one per level that set the sandbox', async () => {
    const plan = await planJson({ dir: 'privileges', args: [] })
    assert.deepEqual(plan.sandboxWarnings, [
      {
        kind: 'root',
        level: 'eval',
        where: 'evals/installs-deps.eval.ts',
        file: 'evals/installs-deps.eval.ts',
        message:
          'running as root in the sandbox: evals/installs-deps.eval.ts (docker({ root: true }))',
      },
      {
        kind: 'root',
        level: 'eval',
        where: 'evals/installs-packages.eval.ts',
        file: 'evals/installs-packages.eval.ts',
        message:
          'running as root in the sandbox: evals/installs-packages.eval.ts (docker({ root: true }))',
      },
      {
        kind: 'devices',
        level: 'eval',
        where: 'evals/boots-emulator.eval.ts',
        file: 'evals/boots-emulator.eval.ts',
        devices: ['kvm'],
        message:
          "host devices in the sandbox: evals/boots-emulator.eval.ts (docker({ devices: ['kvm'] }))",
      },
      {
        kind: 'capabilities',
        level: 'eval',
        where: 'evals/installs-deps.eval.ts',
        file: 'evals/installs-deps.eval.ts',
        capabilities: ['NET_ADMIN'],
        message:
          "extra capabilities in the sandbox: evals/installs-deps.eval.ts (docker({ capabilities: ['NET_ADMIN'] }))",
      },
      {
        kind: 'capabilities',
        level: 'config',
        where: 'reeval.config.ts',
        file: null,
        capabilities: ['NET_RAW'],
        message:
          "extra capabilities in the sandbox: reeval.config.ts (docker({ capabilities: ['NET_RAW'] }))",
      },
    ])
  })

  test('print in the text plan, the agent output and as GitHub annotations', async () => {
    const p = await fixture('plan/privileges')
    const plain = await runCli(p.dir, ['run', '--dry-run', '--ui', 'plain'])
    assert.equal(plain.code, 0, plain.stdout + plain.stderr)
    assertRootWarning(plain.stdout)
    assert.match(
      plain.stdout,
      /^ {2}⚠ {2}Warning: extra capabilities in the sandbox: reeval\.config\.ts \(docker\(\{ capabilities: \['NET_RAW'\] \}\)\)$/m,
    )
    assert.doesNotMatch(plain.stdout, /^::warning/m, 'no annotations outside GitHub Actions')
    const agent = await runCli(p.dir, ['run', '--dry-run', '--ui', 'agent'])
    assertRootWarning(agent.stdout)
    const gh = await runCli(p.dir, ['run', '--dry-run', '--ui', 'plain'], {
      env: { GITHUB_ACTIONS: 'true' },
    })
    assertRootWarning(gh.stdout)
    assert.match(
      gh.stdout,
      /^::warning file=evals\/installs-deps\.eval\.ts,title=Sandbox runs as root::running as root in the sandbox: evals\/installs-deps\.eval\.ts \(docker\(\{ root: true \}\)\)$/m,
    )
    assert.match(
      gh.stdout,
      /^::warning title=Sandbox has extra capabilities::extra capabilities in the sandbox: reeval\.config\.ts/m,
    )
    assert.match(
      gh.stdout,
      /^::warning file=evals\/boots-emulator\.eval\.ts,title=Sandbox has host devices::host devices in the sandbox: evals\/boots-emulator\.eval\.ts \(docker\(\{ devices: \['kvm'\] \}\)\)$/m,
    )
  })

  test('canary: an eval without root gets no warning, so the check fails', async () => {
    const p = await fixture('plan/privileges')
    const r = await runCli(p.dir, ['run', '--dry-run', '--ui', 'plain', 'stays-unprivileged'])
    assert.equal(r.code, 0, r.stdout + r.stderr)
    assert.throws(() => assertRootWarning(r.stdout), /no root warning/)
    assert.doesNotMatch(r.stdout, /Warning:/)
    const plan = await planJson({ dir: 'privileges', args: ['stays-unprivileged'] })
    assert.deepEqual(plan.sandboxWarnings, [])
  })
})
