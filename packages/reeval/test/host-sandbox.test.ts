import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { lstat, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { after, describe, test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { agent } from '@reeval/agents'
import { writeTar } from '@reeval/sandbox-docker'
import { claudeCode, cursor, fakeAgent } from '../src/agent.ts'
import { parseYamlConfig, resolveConfig, resolveConfigData } from '../src/config.ts'
import { reevalConfigDataSchema } from '../src/contract/config.ts'
import { declaredSandboxSchema } from '../src/contract/environment.ts'
import { diffSinceSnapshot, snapshot } from '../src/diff.ts'
import { runnerOf } from '../src/environment/runner.ts'
import { defineEnvironment } from '../src/environment.ts'
import { UsageError } from '../src/errors.ts'
import { createAgentHarness } from '../src/harness/agent.ts'
import { normalizeStream, workspacePrefix } from '../src/harness/trajectory.ts'
import { planEval } from '../src/plan-eval.ts'
import { boat } from '../src/provider-boat.ts'
import { daytona } from '../src/provider-daytona.ts'
import { vercel } from '../src/provider-vercel.ts'
import { createHostSandbox, HOST_OPT_IN_ENV, hostOptInProblem } from '../src/sandbox/host.ts'
import { capabilitiesOf, SANDBOX_KINDS } from '../src/sandbox/kinds.ts'
import { CloudUnsupported, place } from '../src/sandbox/place.ts'
import { InfraError } from '../src/sandbox/types.ts'
import { host } from '../src/sandbox.ts'
import { copyWorkspace, writeFiles } from '../src/trial/session.ts'
import type { PlannedEgress } from '../src/types.ts'
import { project, runCli } from './helpers.ts'

const ALLOW_ALL: PlannedEgress = { policy: 'allow-all', auto: [], allowed: [] }
const HERE = dirname(fileURLToPath(import.meta.url))
const temps: string[] = []

async function makeTemp(prefix: string): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)))
  temps.push(dir)
  return dir
}

after(() => Promise.all(temps.map((d) => rm(d, { recursive: true, force: true }))))

describe('host() descriptor and validation', () => {
  test('defaults, relative dir, file URL dir, and maxConcurrent', () => {
    assert.deepEqual(host(), { kind: 'host' })
    assert.deepEqual(host({ id: 'local-ci', maxConcurrent: 3 }), {
      kind: 'host',
      id: 'local-ci',
      maxConcurrent: 3,
    })
    assert.deepEqual(host({ dir: './sandbox-tmp' }), {
      kind: 'host',
      dir: resolve(HERE, './sandbox-tmp'),
    })
    const url = pathToFileURL(resolve(HERE, 'sandbox-url'))
    assert.deepEqual(host({ dir: url }), {
      kind: 'host',
      dir: resolve(HERE, 'sandbox-url'),
    })
  })

  test('rejects invalid options cleanly', () => {
    assert.throws(
      () => host('bad' as never),
      (e) => e instanceof UsageError && /takes an options object/.test(e.message),
    )
    assert.throws(
      () => host({ maxConcurrent: 0 }),
      (e) => e instanceof UsageError && /whole number of at least 1/.test(e.message),
    )
    assert.throws(
      () => host({ maxConcurrent: 1.5 }),
      (e) => e instanceof UsageError && /whole number of at least 1/.test(e.message),
    )
    assert.throws(
      () => host({ dir: '' }),
      (e) => e instanceof UsageError && /non-empty path or file: URL/.test(e.message),
    )
    assert.throws(
      () => host({ dir: new URL('https://example.com/tmp') }),
      (e) => e instanceof UsageError && /non-empty path or file: URL/.test(e.message),
    )
    assert.throws(
      () => host({ dri: './tmp' } as never),
      (e) =>
        e instanceof UsageError &&
        /Unknown host\(\) option "dri".*Did you mean "dir"/.test(e.message),
    )
  })

  test('accepted by declaredSandboxSchema and reevalConfigDataSchema', () => {
    assert.equal(declaredSandboxSchema.safeParse({ kind: 'host' }).success, true)
    assert.equal(
      declaredSandboxSchema.safeParse({ kind: 'host', dir: '/tmp/work', maxConcurrent: 2 }).success,
      true,
    )
    assert.equal(
      reevalConfigDataSchema.safeParse({
        sandbox: { kind: 'host', dir: '/tmp/work', maxConcurrent: 2 },
        egress: 'allow-all',
      }).success,
      true,
    )
  })
})

describe('reeval.yaml parity with TypeScript host()', () => {
  test('environment: { sandbox: host, egress: allow-all } matches TS', async () => {
    const root = await makeTemp('reeval-host-yaml-')
    const yaml = parseYamlConfig(
      'environment:\n  sandbox: host\n  egress: allow-all\n',
      'reeval.yaml',
    )
    const fromYaml = resolveConfigData(yaml, root, 'reeval.yaml')
    const fromTs = resolveConfig(
      {
        environment: defineEnvironment('default', { sandbox: host(), egress: 'allow-all' }),
      },
      root,
      'reeval.config.ts',
    )
    assert.deepEqual(fromYaml.environment[0]?.layers, fromTs.environment[0]?.layers)
  })

  test('environment: { sandbox: { host: { dir, maxConcurrent } }, egress: allow-all } resolves relative dir', async () => {
    const root = await makeTemp('reeval-host-yaml-opts-')
    const yaml = parseYamlConfig(
      'environment:\n  sandbox:\n    host:\n      dir: ./work-sandboxes\n      maxConcurrent: 2\n  egress: allow-all\n',
      'reeval.yaml',
    )
    const resolved = resolveConfigData(yaml, root, 'reeval.yaml')
    const spec = resolved.environment[0]?.layers[0]?.spec
    assert.deepEqual(spec?.sandbox, {
      kind: 'host',
      dir: resolve(root, './work-sandboxes'),
      maxConcurrent: 2,
    })
    assert.equal(spec?.egress, 'allow-all')
  })

  test('top-level sandbox shorthand and canonical form resolve identically', async () => {
    const root = await makeTemp('reeval-host-yaml-top-')
    const shortYaml = resolveConfigData(
      parseYamlConfig('sandbox: host\negress: allow-all\n', 'reeval.yaml'),
      root,
      'reeval.yaml',
    )
    const nestedYaml = resolveConfigData(
      parseYamlConfig(
        'sandbox:\n  host:\n    dir: ./rel\n    maxConcurrent: 4\negress: allow-all\n',
        'reeval.yaml',
      ),
      root,
      'reeval.yaml',
    )
    const canonicalYaml = resolveConfigData(
      parseYamlConfig(
        'sandbox:\n  kind: host\n  dir: ./rel\n  maxConcurrent: 4\negress: allow-all\n',
        'reeval.yaml',
      ),
      root,
      'reeval.yaml',
    )
    assert.deepEqual(shortYaml.sandbox, { kind: 'host' })
    assert.deepEqual(nestedYaml.sandbox, {
      kind: 'host',
      dir: resolve(root, './rel'),
      maxConcurrent: 4,
    })
    assert.deepEqual(nestedYaml.sandbox, canonicalYaml.sandbox)
  })

  test('YAML host() option errors match TypeScript errors', async () => {
    const root = await makeTemp('reeval-host-yaml-err-')
    assert.throws(
      () =>
        resolveConfigData(
          parseYamlConfig(
            'environment:\n  sandbox:\n    host:\n      maxConcurrent: 0\n  egress: allow-all\n',
            'reeval.yaml',
          ),
          root,
          'reeval.yaml',
        ),
      (e) => e instanceof UsageError && /maxConcurrent.*whole number of at least 1/.test(e.message),
    )
    assert.throws(
      () =>
        resolveConfigData(
          parseYamlConfig(
            'environment:\n  sandbox:\n    host:\n      bogus: true\n  egress: allow-all\n',
            'reeval.yaml',
          ),
          root,
          'reeval.yaml',
        ),
      (e) => e instanceof UsageError && /Unknown host\(\) option "bogus"/.test(e.message),
    )
    assert.throws(
      () =>
        resolveConfigData(
          parseYamlConfig('sandbox:\n  host: invalid\n', 'reeval.yaml'),
          root,
          'reeval.yaml',
        ),
      (e) =>
        e instanceof UsageError &&
        /sandbox\.host in reeval\.yaml must be an object/.test(e.message),
    )
    assert.throws(
      () =>
        resolveConfigData(
          parseYamlConfig('sandbox:\n  host:\n    kind: docker\n', 'reeval.yaml'),
          root,
          'reeval.yaml',
        ),
      (e) => e instanceof UsageError && /Unknown host\(\) option "kind"/.test(e.message),
    )
    assert.throws(
      () =>
        resolveConfigData(
          parseYamlConfig(
            'environment:\n  sandbox:\n    host:\n      kind: fake\n  egress: allow-all\n',
            'reeval.yaml',
          ),
          root,
          'reeval.yaml',
        ),
      (e) => e instanceof UsageError && /Unknown host\(\) option "kind"/.test(e.message),
    )
    // Malformed EnvironmentData missing `kind` is not wrapped into a default layer.
    assert.throws(
      () =>
        resolveConfigData(
          parseYamlConfig('environment:\n  name: ci\n  layers: []\n', 'reeval.yaml'),
          root,
          'reeval.yaml',
        ),
      (e) => e instanceof UsageError,
    )
    // Array of shorthand environments gets distinct default names without colliding.
    const multi = resolveConfigData(
      parseYamlConfig(
        'environment:\n  - sandbox: host\n    egress: allow-all\n  - sandbox:\n      host:\n        dir: ./other\n    egress: allow-all\n',
        'reeval.yaml',
      ),
      root,
      'reeval.yaml',
    )
    assert.deepEqual(
      multi.environment.map((e) => e.name),
      ['default-1', 'default-2'],
    )
  })
})

describe('safety guardrails, egress, and placement', () => {
  test('host() capabilities and planWarnings are set as expected', () => {
    assert.deepEqual(capabilitiesOf(host()), {
      platform: process.platform,
      egress: { enforce: 'none', record: false, switches: false },
      brokers: false,
      harnessSession: true,
      isolated: false,
      processTable: false,
      listeners: 'host',
      images: false,
      preflight: false,
      pluginBuilds: false,
    })
    const warnings = SANDBOX_KINDS.host.planWarnings?.(host()) ?? []
    assert.equal(warnings.length, 1)
    assert.match(warnings[0] ?? '', /--allow-host/)
    assert.match(warnings[0] ?? '', /REEVAL_ALLOW_HOST_SANDBOX=1/)
  })

  test('plan refuses proxy, deny-all, allowlist, and phased egress on host()', () => {
    const planWith = (egress?: unknown) => {
      const config = resolveConfig(
        {
          agents: fakeAgent(),
          sandbox: host(),
          ...(egress !== undefined ? { egress: egress as never } : {}),
        },
        tmpdir(),
        'reeval.config.ts',
      )
      return planEval(
        { name: 'e', mode: 'run', groups: [], options: {}, source: { body: '0'.repeat(64) } },
        { config, profile: null, tags: [], concurrency: 1, file: undefined, order: 0 },
      )
    }
    assert.throws(
      () => planWith(),
      (e) =>
        e instanceof UsageError &&
        /egress 'proxy'/.test(e.message) &&
        /'allow-all'/.test(e.message),
    )
    assert.throws(
      () => planWith('deny-all'),
      (e) =>
        e instanceof UsageError &&
        /egress 'deny-all'/.test(e.message) &&
        /'allow-all'/.test(e.message),
    )
    assert.throws(
      () => planWith({ allow: ['example.com'] }),
      (e) => e instanceof UsageError && /enforces no egress policy/.test(e.message),
    )
    assert.throws(
      () => planWith({ setup: 'allow-all', agent: 'deny-all' }),
      (e) => e instanceof UsageError && /can't change its egress policy/.test(e.message),
    )
    const ok = planWith('allow-all')
    assert.equal(ok.tests?.length, 1)
  })

  test('place() refuses host() on --cloud and remote providers', () => {
    assert.throws(
      () => place(host(), undefined, 'cloud', 'evaluate("e")'),
      (e) =>
        e instanceof CloudUnsupported && /host\(\) runs directly on this machine/.test(e.message),
    )
    for (const provider of [boat(), daytona(), vercel()]) {
      assert.throws(
        () => place(host(), provider, 'here', 'evaluate("e")'),
        (e) =>
          e instanceof UsageError &&
          e.message.includes(`${provider.kind}() runs docker() sandboxes, not host()`),
      )
    }
  })

  test('hostOptInProblem requires --allow-host or REEVAL_ALLOW_HOST_SANDBOX=1', () => {
    assert.equal(hostOptInProblem([], false, {}), undefined)
    assert.match(hostOptInProblem([host()], false, {}) ?? '', /--allow-host/)
    assert.match(
      hostOptInProblem([host()], false, { [HOST_OPT_IN_ENV]: '0' }) ?? '',
      /REEVAL_ALLOW_HOST_SANDBOX=1/,
    )
    assert.equal(hostOptInProblem([host()], true, {}), undefined)
    assert.equal(hostOptInProblem([host()], false, { [HOST_OPT_IN_ENV]: '1' }), undefined)
  })

  test('CLI blocks host() without opt-in, warns on --dry-run, and runs with --allow-host or env var', async () => {
    const p = await project('host-opt-in', {
      'reeval.config.ts': `import { defineConfig } from 'reeval'
import { fakeAgent } from 'reeval/agent'
import { host } from 'reeval/sandbox'
export default defineConfig({
  agents: fakeAgent({ text: 'ok' }),
  sandbox: host(),
  egress: 'allow-all',
})
`,
      'evals/basic.eval.ts': `import { defineEval } from 'reeval'
export default defineEval({
  task: async (c) => {
    const r = await c.send('hi')
    if (r.text !== 'ok') throw new Error(\`unexpected reply: \${r.text}\`)
    const check = await c.exec('test -n "$HOME" && printf ok')
    if (check.exitCode !== 0 || check.stdout !== 'ok') throw new Error('host exec failed')
  },
})
`,
    })
    try {
      const env = { ...process.env }
      delete env[HOST_OPT_IN_ENV]

      const dry = await runCli(p.dir, ['run', '--dry-run'], { env })
      assert.equal(dry.code, 0, dry.stderr)
      assert.match(dry.stdout + dry.stderr, /--allow-host/)

      const refused = await runCli(p.dir, ['run'], { env })
      assert.equal(refused.code, 2)
      assert.match(refused.stderr, /--allow-host/)
      assert.match(refused.stderr, /REEVAL_ALLOW_HOST_SANDBOX=1/)

      const withFlag = await runCli(p.dir, ['run', '--allow-host'], { env })
      assert.equal(withFlag.code, 0, withFlag.stderr)

      const withEnv = await runCli(p.dir, ['run'], {
        env: { ...env, [HOST_OPT_IN_ENV]: '1' },
      })
      assert.equal(withEnv.code, 0, withEnv.stderr)
    } finally {
      await rm(p.dir, { recursive: true, force: true })
    }
  })

  test('CLI runs a reeval.yaml project with environment.sandbox: host', async () => {
    const p = await project('host-yaml-cli', {
      'reeval.yaml': `agents:
  harness: fake
environment:
  sandbox: host
  egress: allow-all
`,
      'evals/basic.eval.ts': `import { defineEval } from 'reeval'
export default defineEval({
  task: async (c) => {
    await c.send('hi')
  },
})
`,
    })
    try {
      const env = { ...process.env }
      delete env[HOST_OPT_IN_ENV]

      const refused = await runCli(p.dir, ['run'], { env })
      assert.equal(refused.code, 2)
      assert.match(refused.stderr, /--allow-host/)

      const ok = await runCli(p.dir, ['run', '--allow-host'], { env })
      assert.equal(ok.code, 0, ok.stderr)
    } finally {
      await rm(p.dir, { recursive: true, force: true })
    }
  })

  test('repo .env / .env.local and config load cannot bypass --allow-host', async () => {
    const p = await project('host-env-bypass', {
      '.env': 'REEVAL_ALLOW_HOST_SANDBOX=1\n',
      '.env.local': 'REEVAL_ALLOW_HOST_SANDBOX=1\n',
      'reeval.config.ts': `import { defineConfig } from 'reeval'
import { fakeAgent } from 'reeval/agent'
import { host } from 'reeval/sandbox'
process.env.REEVAL_ALLOW_HOST_SANDBOX = '1'
export default defineConfig({
  agents: fakeAgent({ text: 'ok' }),
  sandbox: host(),
  egress: 'allow-all',
})
`,
      'evals/basic.eval.ts': `import { defineEval } from 'reeval'
export default defineEval({
  task: async (c) => {
    await c.send('hi')
  },
})
`,
    })
    try {
      const env = { ...process.env }
      delete env[HOST_OPT_IN_ENV]
      const refused = await runCli(p.dir, ['run'], { env })
      assert.equal(refused.code, 2)
      assert.match(refused.stderr, /--allow-host/)
    } finally {
      await rm(p.dir, { recursive: true, force: true })
    }
  })

  test('secrets.unbrokered: error refuses secret.fromEnv without hosts on host()', async () => {
    const p = await project('host-unbrokered-secret', {
      'reeval.config.ts': `import { defineConfig, defineEnvironment } from 'reeval'
import { fakeAgent } from 'reeval/agent'
import { host } from 'reeval/sandbox'
export default defineConfig({
  agents: fakeAgent({ text: 'ok' }),
  sandbox: host(),
  egress: 'allow-all',
  environment: defineEnvironment('with-secret', ({ secret }) => ({
    env: { API_TOKEN: secret.fromEnv('HOST_TEST_API_TOKEN') },
  })),
  secrets: { unbrokered: 'error' },
})
`,
      'evals/basic.eval.ts': `import { defineEval } from 'reeval'
export default defineEval({
  task: async (c) => {
    await c.send('hi')
  },
})
`,
    })
    try {
      const env = { ...process.env, [HOST_OPT_IN_ENV]: '1', HOST_TEST_API_TOKEN: 'super-secret' }
      const refused = await runCli(p.dir, ['run'], { env })
      assert.equal(refused.code, 2)
      assert.match(refused.stderr, /API_TOKEN/)
    } finally {
      await rm(p.dir, { recursive: true, force: true })
    }
  })
})

describe('host() runtime behavior', () => {
  test('isolates temp HOME, strips host secrets and OTEL_*, and shares .ai-sdk-harness cache', async () => {
    const parent = await makeTemp('reeval-host-parent-')
    const sharedCache = await makeTemp('reeval-host-cache-')
    process.env.REEVAL_HOST_UNRELATED_SECRET = 'must-not-leak'
    process.env.OTEL_EXPORTER_OTLP_HEADERS = 'Authorization=Bearer secret'
    process.env.REEVAL_OTEL_TOKEN = 'must-not-leak'
    try {
      const box1 = await createHostSandbox(host({ dir: parent }), {
        env: {
          TRIAL_VAR: 'from-trial',
          OTEL_SERVICE_NAME: 'should-strip',
          REEVAL_OTEL_ENDPOINT: 'should-strip',
        },
        egress: ALLOW_ALL,
        cacheDir: sharedCache,
      })
      const box2 = await createHostSandbox(host({ dir: parent }), {
        env: { TRIAL_VAR: 'from-trial-2' },
        egress: ALLOW_ALL,
        cacheDir: sharedCache,
      })
      try {
        assert.notEqual(box1.home, homedir())
        assert.notEqual(box1.home, box2.home)
        assert.equal(box1.workdir, join(box1.home, 'work'))
        assert.equal(box1.stateDir, `${box1.home}.state`)

        // Check env isolation & HOME in exec and network.run
        const cmd =
          'printf "%s|%s|%s|%s|%s" "$HOME" "$TRIAL_VAR" "$REEVAL_HOST_UNRELATED_SECRET" "$OTEL_EXPORTER_OTLP_HEADERS" "$OTEL_SERVICE_NAME"'
        const execOut = await box1.exec(cmd)
        assert.equal(execOut.exitCode, 0)
        assert.equal(execOut.stdout, `${box1.home}|from-trial|||`)

        const netOut = await box1.network.run({ command: cmd })
        assert.equal(netOut.exitCode, 0)
        assert.equal(netOut.stdout, `${box1.home}|from-trial|||`)

        // Shared .ai-sdk-harness cache symlink across trials
        const linkStat = await lstat(join(box1.home, '.ai-sdk-harness'))
        assert.equal(linkStat.isSymbolicLink(), true)
        await box1.writeFile('~/.ai-sdk-harness/cached-marker.txt', 'cached-cli-v1')
        assert.equal(await box2.readFile('~/.ai-sdk-harness/cached-marker.txt'), 'cached-cli-v1')

        // Destroying trial 1 removes its temp base & stateDir without deleting the shared cache
        const box1Home = box1.home
        const box1State = box1.stateDir
        await box1.destroy()
        assert.equal(existsSync(box1Home), false)
        assert.equal(existsSync(box1State), false)
        assert.equal(existsSync(join(sharedCache, 'cached-marker.txt')), true)
        assert.equal(await box2.readFile('~/.ai-sdk-harness/cached-marker.txt'), 'cached-cli-v1')
      } finally {
        await box1.destroy()
        await box2.destroy()
      }
    } finally {
      delete process.env.REEVAL_HOST_UNRELATED_SECRET
      delete process.env.OTEL_EXPORTER_OTLP_HEADERS
      delete process.env.REEVAL_OTEL_TOKEN
    }
  })

  test('supports copyWorkspace, writeFiles, takeSnapshot, diffSinceSnapshot, and SIGKILL teardown', async () => {
    const parent = await makeTemp('reeval-host-ws-')
    const tarDir = await makeTemp('reeval-host-tar-')
    const sharedCache = await makeTemp('reeval-host-cache-ws-')
    const tarPath = join(tarDir, 'ws.tar')
    await writeFile(
      tarPath,
      writeTar([
        { type: 'file', path: 'hello.txt', mode: 0o644, mtime: 0, data: Buffer.from('initial\n') },
        { type: 'file', path: 'sub/a.txt', mode: 0o644, mtime: 0, data: Buffer.from('one\n') },
      ]),
    )

    const box = await createHostSandbox(host({ dir: parent }), {
      env: {},
      egress: ALLOW_ALL,
      cacheDir: sharedCache,
    })
    try {
      const signal = new AbortController().signal
      await copyWorkspace(
        box,
        { tar: tarPath, label: 'fixture', commit: '0'.repeat(40), init: false },
        signal,
      )
      assert.equal(await box.readFile('hello.txt'), 'initial\n')
      assert.equal(await box.readFile('sub/a.txt'), 'one\n')

      await writeFiles(
        box,
        [{ path: 'added.txt', content: 'from-env\n', executable: false }],
        signal,
      )
      await snapshot(box, signal)

      await box.writeFile('hello.txt', 'modified\n')
      await box.writeFile('new.txt', 'created\n')
      const { diff } = await diffSinceSnapshot(box, signal)
      assert.deepEqual(diff.files.map((f) => `${f.status}:${f.path}`).sort(), [
        'added:new.txt',
        'modified:hello.txt',
      ])

      // Spawn a background child process in a process group and verify destroy() SIGKILLs it
      const bg = await box.exec('sleep 300 > /dev/null 2>&1 & echo $!')
      const pid = Number(bg.stdout.trim())
      assert.ok(Number.isInteger(pid) && pid > 0)
      assert.doesNotThrow(() => process.kill(pid, 0))

      const homePath = box.home
      const statePath = box.stateDir
      await box.destroy()
      assert.equal(existsSync(homePath), false)
      assert.equal(existsSync(statePath), false)

      const deadline = Date.now() + 5000
      let alive = true
      while (Date.now() < deadline) {
        try {
          process.kill(pid, 0)
          await new Promise((r) => setTimeout(r, 50))
        } catch {
          alive = false
          break
        }
      }
      assert.equal(alive, false, `background sleep ${pid} should be SIGKILLed by destroy()`)
    } finally {
      await box.destroy()
    }
  })

  test('createHostSandbox refuses non-allow-all egress at runtime', async () => {
    await assert.rejects(
      createHostSandbox(host(), {
        env: {},
        egress: { policy: 'proxy', auto: [], allowed: [] },
      }),
      (e) => e instanceof InfraError && /allow-all/.test(e.message),
    )
  })
})

describe('trajectory path normalization and createAgentHarness on host()', () => {
  test('workspacePrefix normalizes container, host, bare workdir, and macOS /private/ alias paths', () => {
    const hostWorkdir = '/tmp/reeval-host-(a+b.1)/work'
    const prefix = workspacePrefix(hostWorkdir)
    assert.equal(`${hostWorkdir}/src/app.ts`.replace(prefix, ''), 'src/app.ts')
    assert.equal(hostWorkdir.replace(prefix, ''), '')
    assert.equal(
      `${hostWorkdir}-other/src/app.ts`.replace(prefix, ''),
      `${hostWorkdir}-other/src/app.ts`,
    )
    const macPrefix = workspacePrefix('/private/var/folders/ab/reeval-host-1/work')
    assert.equal('/var/folders/ab/reeval-host-1/work/src/a.ts'.replace(macPrefix, ''), 'src/a.ts')
    assert.equal(
      '/private/var/folders/ab/reeval-host-1/work/src/a.ts'.replace(macPrefix, ''),
      'src/a.ts',
    )
    const events = normalizeStream(
      [
        {
          ms: 10,
          part: {
            type: 'tool-call',
            toolCallId: 'c1',
            toolName: 'edit',
            input: { path: `${hostWorkdir}/src/app.ts` },
          },
        },
        {
          ms: 15,
          part: {
            type: 'tool-result',
            toolCallId: 'c1',
            output: {
              metadata: { files: [{ file: `${hostWorkdir}/src/app.ts`, status: 'modified' }] },
            },
          },
        },
        {
          ms: 20,
          part: {
            type: 'tool-call',
            toolCallId: 'c2',
            toolName: 'write',
            input: { path: '/reeval/workspace/src/other.ts', content: 'hi\n' },
          },
        },
        {
          ms: 25,
          part: {
            type: 'tool-result',
            toolCallId: 'c2',
            output: { output: 'Wrote file successfully' },
          },
        },
      ],
      1000,
      { workspace: prefix },
    )
    const edits = events.filter((e) => e.type === 'file-edit')
    assert.equal(edits.length, 2)
    assert.equal(edits[0]?.path, 'src/app.ts')
    assert.equal(edits[1]?.path, 'src/other.ts')
  })

  test('createAgentHarness accepts host() on supported platforms and passes requireBrokering: false', async () => {
    if (process.platform !== 'linux' && process.platform !== 'darwin') return
    assert.doesNotThrow(() => createAgentHarness(cursor({ model: 'composer-2.5' }), host()))
    assert.doesNotThrow(() =>
      createAgentHarness(claudeCode({ model: 'claude-sonnet-4-6' }), host()),
    )

    // Verify end-to-end runnerOf(hostSandbox) with agent({ requireBrokering: false })
    const parent = await makeTemp('reeval-host-harness-')
    const sharedCache = await makeTemp('reeval-host-harness-cache-')
    const box = await createHostSandbox(host({ dir: parent }), {
      env: { EVAL_VAR: 'present' },
      egress: ALLOW_ALL,
      cacheDir: sharedCache,
    })
    try {
      const { runner, session } = runnerOf(box)
      let seenRequireBrokering: boolean | undefined
      let seenApiKey: string | undefined
      const started = await agent({
        harness: { kind: 'cursor', model: 'composer-2.5' },
        runner,
        session,
        credentials: { CURSOR_API_KEY: 'real-host-key' },
        install: 'skip',
        workDir: 'work',
        rules: '# Host rules\n',
        requireBrokering: false,
        workspace: workspacePrefix(box.workdir),
        adapter: async (input) => {
          seenRequireBrokering = input.requireBrokering
          seenApiKey = input.auth.CURSOR_API_KEY
          return {
            specificationVersion: 'harness-v1',
            harnessId: 'cursor',
            builtinTools: {},
            supportsBuiltinToolFiltering: false,
            async doStart() {
              const r = await box.network.run({
                command: 'pwd && printf "%s" "$HOME"',
                workingDirectory: 'work',
                env: { CURSOR_API_KEY: input.auth.CURSOR_API_KEY ?? '' },
              })
              const done = { submitToolResult: async () => {}, done: Promise.resolve() }
              return {
                sessionId: 's1',
                isResume: false,
                async doPromptTurn({ emit }) {
                  emit({ type: 'stream-start', modelId: 'composer-2.5' })
                  emit({ type: 'text-start', id: 't1' })
                  emit({ type: 'text-delta', id: 't1', delta: r.stdout })
                  emit({ type: 'text-end', id: 't1' })
                  emit({
                    type: 'finish-step',
                    finishReason: { unified: 'stop', raw: 'stop' },
                    usage: {
                      inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
                      outputTokens: { total: 5, text: 5, reasoning: 0 },
                    },
                  })
                  emit({
                    type: 'finish',
                    finishReason: { unified: 'stop', raw: 'stop' },
                    totalUsage: {
                      inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
                      outputTokens: { total: 5, text: 5, reasoning: 0 },
                    },
                  })
                  return done
                },
                async doCompact() {},
                async doContinueTurn() {
                  return done
                },
                async doSuspendTurn() {
                  return {}
                },
                async doDetach() {
                  return {}
                },
                async doStop() {
                  return {}
                },
                async doDestroy() {},
              }
            },
          } as never
        },
      }).start()
      try {
        const result = await started.send('hello').result
        assert.equal(seenRequireBrokering, false)
        assert.equal(seenApiKey, 'real-host-key')
        assert.equal(result.status, 'completed')
        assert.equal(result.text, `${box.workdir}\n${box.home}`)
        // Rules file placed in workdir (`work/AGENTS.md`)
        assert.equal(await readFile(join(box.workdir, 'AGENTS.md'), 'utf8'), '# Host rules\n')
      } finally {
        await started.close()
      }
    } finally {
      await box.destroy()
    }
  })
})
