// A worker (engine/worker.ts) driven in-process over a fake channel: hello, collecting, running a
// selection with leases over the channel, load errors, cancel, orphaning and unhandled errors.
import assert from 'node:assert/strict'
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, test } from 'node:test'
import { loadConfig } from '../src/config.ts'
import { type FromWorker, PROTOCOL, type ToWorker } from '../src/engine/protocol.ts'
import {
  declarePlanned,
  getConfigGraders,
  getRunContext,
  registerGroup,
  registerTest,
} from '../src/engine/runtime.ts'
import { type Channel, startWorker } from '../src/engine/worker.ts'
import { callService, hasServiceChannel } from '../src/scheduler/services.ts'
import type { RunContext } from '../src/types.ts'
import { fakeConfig, pkgRoot, tempDir } from './helpers.ts'

// Eval files load through jiti, not this process's own module graph, so they reach the runtime
// the worker installed through a global.
Object.assign(globalThis, {
  __es: { registerTest, registerGroup, getRunContext, declarePlanned },
})

const DEFINED = Symbol.for('reeval.defined')

/** `defineEval` records every call process-wide; clear it between worker tests. */
afterEach(() => {
  delete (globalThis as Record<symbol, unknown>)[DEFINED]
})

/** A channel whose main process closes it once `done` arrives, as forkWorker's does. */
function fakeChannel({ closeAfterDone = true } = {}) {
  const sent: FromWorker[] = []
  let deliver: (m: ToWorker) => void = () => {}
  let disconnect = () => {}
  const exits: number[] = []
  let exited = () => {}
  const exit = new Promise<void>((resolve) => {
    exited = resolve
  })
  const channel: Channel = {
    send: (message) => {
      sent.push(message)
      if (message.t === 'done' && closeAfterDone) setTimeout(() => disconnect(), 1)
    },
    onMessage: (listener) => {
      deliver = listener
    },
    onDisconnect: (listener) => {
      disconnect = listener
    },
    exit: (code) => {
      exits.push(code)
      exited()
    },
  }
  return {
    channel,
    sent,
    exits,
    exit,
    send: (m: ToWorker) => deliver(m),
    disconnect: () => disconnect(),
    types: () => sent.map((m) => m.t),
  }
}

async function evalFile(
  body: string,
  { stub = true } = {},
): Promise<{ root: string; file: string; run: RunContext; id: string }> {
  const root = tempDir('worker')
  mkdirSync(join(root, 'evals'), { recursive: true })
  mkdirSync(join(root, 'node_modules'), { recursive: true })
  mkdirSync(join(root, 'sandboxes'), { recursive: true })
  try {
    symlinkSync(pkgRoot, join(root, 'node_modules/reeval'))
  } catch {
    symlinkSync(pkgRoot, join(root, 'node_modules/reeval'), 'junction')
  }
  const configPath = join(root, 'reeval.config.ts')
  writeFileSync(configPath, fakeConfig())
  const slug = `w-${Math.random().toString(36).slice(2, 10)}`
  const prelude = `import { defineEval } from 'reeval'\nconst { registerTest, registerGroup, getRunContext, declarePlanned } = (globalThis as any).__es\n`
  const file = join(root, `evals/${slug}.eval.ts`)
  writeFileSync(
    file,
    stub ? `${prelude}${body}\nexport default defineEval({ skip: true, async task() {} })\n` : body,
  )
  const config = await loadConfig(configPath)
  const run = {
    runId: 'worker-test',
    config,
    stagingDir: join(root, '.reeval/staging/run'),
    concurrency: 4,
    tags: [],
    suite: null,
  } as RunContext
  return { root, file, run, id: slug }
}

const stubEvalName = (id: string) => `${id} [fake/fake/fake#1]`

const until = async (check: () => boolean) => {
  while (!check()) await new Promise((resolve) => setTimeout(resolve, 5))
}

type CollectedWire = Extract<FromWorker, { t: 'collected' }>

const collectedMsg = (sent: FromWorker[]) => {
  const err = sent.find((m) => m.t === 'load-error') as { error?: { message?: string } }
  if (err) assert.fail(err.error?.message ?? 'load-error')
  const msg = sent.find((m) => m.t === 'collected')
  assert.ok(msg && msg.t === 'collected')
  return msg
}

/** The fields the worker sends, without planned-eval metadata on defineEval stubs. */
const wireTests = (msg: CollectedWire) =>
  msg.tests.map((t) => ({
    index: t.index,
    name: t.name,
    groups: t.groups,
    mode: t.mode,
    ...(t.mode === 'run' && t.trial && (t.trial.name !== undefined || t.trial.inputs)
      ? {
          trial: {
            ...(t.trial.name !== undefined ? { name: t.trial.name } : {}),
            ...(t.trial.inputs ? { inputs: t.trial.inputs } : {}),
          },
        }
      : {}),
  }))

describe('startWorker', () => {
  test('a cancel aborts the running trials; an orphaned worker cancels, finishes and exits', async () => {
    const waitsBody = `
registerTest('waits', { mode: 'run' }, async (h) => {
  await new Promise((resolve) => h.signal.addEventListener('abort', resolve))
  h.signal.throwIfAborted()
})
`
    const c = fakeChannel()
    startWorker(c.channel)
    const { file, run } = await evalFile(waitsBody)
    c.send({ t: 'init', run, file, select: [0] })
    await until(() => c.sent.some((m) => m.t === 'start'))
    c.send({ t: 'cancel' })
    await c.exit
    const canceled = c.sent
      .filter((m): m is Extract<FromWorker, { t: 'result' }> => m.t === 'result' && m.index === 0)
      .at(-1)
    assert.equal(canceled?.result.state, 'failed')
    assert.equal(canceled?.result.errors[0]?.name, 'AbortError')
    assert.equal(canceled?.result.errors[0]?.message, 'The run was canceled')
  })

  test('an orphaned worker with a running trial disconnects and exits', async () => {
    const orphan = fakeChannel()
    startWorker(orphan.channel)
    const second = await evalFile(`
registerTest('waits', { mode: 'run' }, async (h) => {
  await new Promise((resolve) => h.signal.addEventListener('abort', resolve))
})
`)
    orphan.send({ t: 'init', run: second.run, file: second.file, select: [0] })
    await until(() => orphan.sent.some((m) => m.t === 'start'))
    orphan.disconnect()
    await orphan.exit
    assert.deepEqual(orphan.exits.slice(0, 1), [0])
  })

  test('says hello, collects, reports the tests with their trials, harnesses and trait keys, and exits', async () => {
    const c = fakeChannel()
    startWorker(c.channel)
    assert.deepEqual(c.sent[0], { t: 'hello', protocol: PROTOCOL })
    const { file, run, id } = await evalFile(`
if (!(globalThis as any).__es.getRunContext().config.root) throw new Error('no run context')
registerGroup('g', 'run', () => {
  registerTest('a [x#1]', { mode: 'run', trial: { name: 'a' } }, async () => {})
})
registerTest('todo', { mode: 'todo' }, async () => {})
declarePlanned(['a', 'b'], ['lang'])
declarePlanned(['b', 'c'], ['lang', 'os'])
`)
    c.send({ t: 'init', run, file, select: null })
    await c.exit
    assert.deepEqual(c.types(), ['hello', 'collected', 'done'])
    const collected = collectedMsg(c.sent)
    assert.deepEqual(wireTests(collected), [
      { index: 0, name: 'a [x#1]', groups: ['g'], mode: 'run', trial: { name: 'a' } },
      { index: 1, name: 'todo', groups: [], mode: 'todo' },
      { index: 2, name: stubEvalName(id), groups: [], mode: 'skip' },
    ])
    assert.deepEqual(collected.harnesses, ['a', 'b', 'c', 'fake'])
    assert.deepEqual(collected.traits, ['lang', 'os'])
    assert.deepEqual(c.exits, [0])
  })

  test("with inputs asked for, puts what the file's load read first in each trial's inputs", async () => {
    const c = fakeChannel()
    startWorker(c.channel)
    const { root, file, run, id } = await evalFile(`
import { readFileSync } from 'node:fs'
import { NAME } from './helper.ts'
readFileSync(new URL('./data.json', import.meta.url))
registerTest(NAME, { mode: 'run', trial: { name: 'a' } }, async () => {})
registerTest('b', { mode: 'run', trial: { name: 'b', inputs: [{ path: '/x', kind: 'file' }] } }, async () => {})
registerTest('todo', { mode: 'todo' }, async () => {})
`)
    writeFileSync(join(root, 'evals/helper.ts'), "export const NAME: string = 'a'\n")
    writeFileSync(join(root, 'evals/data.json'), '{}\n')
    c.send({ t: 'init', run: { ...run, inputs: true }, file, select: null })
    await c.exit
    const loaded = [
      { path: file, kind: 'eval' },
      { path: join(root, 'evals/data.json'), kind: 'read' },
      { path: join(root, 'evals/helper.ts'), kind: 'module' },
    ]
    const collected = collectedMsg(c.sent)
    assert.deepEqual(wireTests(collected), [
      { index: 0, name: 'a', groups: [], mode: 'run', trial: { name: 'a', inputs: loaded } },
      {
        index: 1,
        name: 'b',
        groups: [],
        mode: 'run',
        trial: { name: 'b', inputs: [...loaded, { path: '/x', kind: 'file' }] },
      },
      { index: 2, name: 'todo', groups: [], mode: 'todo' },
      { index: 3, name: stubEvalName(id), groups: [], mode: 'skip' },
    ])
    assert.deepEqual(collected.harnesses, ['fake'])
    assert.deepEqual(collected.traits, [])
  })

  test("leaves out the tsconfig the loader checks, which jiti doesn't read: a compiled reeval doesn't see the check's reads", async () => {
    const c = fakeChannel()
    startWorker(c.channel)
    const { root, file, run } = await evalFile(`
import { NAME } from './helper.ts'
registerTest(NAME, { mode: 'run', trial: { name: 'a' } }, async () => {})
`)
    writeFileSync(join(root, 'evals/helper.ts'), "export const NAME: string = 'a'\n")
    writeFileSync(join(root, 'evals/tsconfig.json'), '{ "extends": "../tsconfig.base.json" }\n')
    writeFileSync(join(root, 'tsconfig.base.json'), '{ "compilerOptions": { "strict": true } }\n')
    c.send({ t: 'init', run: { ...run, inputs: true }, file, select: null })
    await c.exit
    assert.deepEqual((c.sent[1] as { tests: Array<{ trial?: unknown }> }).tests[0]?.trial, {
      name: 'a',
      inputs: [
        { path: file, kind: 'eval' },
        { path: join(root, 'evals/helper.ts'), kind: 'module' },
      ],
    })
  })

  test("records each loaded file's package scope, whether or not this runtime's resolution reads it", async () => {
    const c = fakeChannel()
    startWorker(c.channel)
    const shared = tempDir('shared')
    writeFileSync(join(shared, 'package.json'), '{ "imports": { "#t": "./t.ts" } }\n')
    writeFileSync(join(shared, 's.ts'), "export { T as S } from '#t'\n")
    writeFileSync(join(shared, 't.ts'), "export const T: string = 's'\n")
    const { root, file, run } = await evalFile(`
import { readFileSync } from 'node:fs'
import dep from 'dep'
import { H } from '#h'
import { S } from '${join(shared, 's.ts')}'
readFileSync(new URL('../fixture/package.json', import.meta.url))
registerTest(dep + H + S, { mode: 'run', trial: { name: 'a' } }, async () => {})
`)
    writeFileSync(join(root, 'package.json'), '{ "name": "project" }\n')
    writeFileSync(join(root, 'evals/package.json'), '{ "imports": { "#h": "./lib/h.ts" } }\n')
    mkdirSync(join(root, 'evals/lib'))
    writeFileSync(join(root, 'evals/lib/h.ts'), "export const H: string = 'h'\n")
    writeFileSync(join(root, 'evals/lib/package.json'), '{}\n')
    mkdirSync(join(root, 'node_modules/dep'), { recursive: true })
    writeFileSync(
      join(root, 'node_modules/dep/package.json'),
      '{ "name": "dep", "main": "index.js" }\n',
    )
    writeFileSync(join(root, 'node_modules/dep/index.js'), "module.exports = 'a'\n")
    mkdirSync(join(root, 'fixture'))
    writeFileSync(join(root, 'fixture/package.json'), '{}\n')
    c.send({ t: 'init', run: { ...run, inputs: true }, file, select: null })
    await c.exit
    assert.deepEqual((c.sent[1] as { tests: Array<{ trial?: unknown }> }).tests[0]?.trial, {
      name: 'a',
      inputs: [
        { path: file, kind: 'eval' },
        ...[
          { path: join(root, 'evals/lib/h.ts'), kind: 'module' },
          { path: join(root, 'evals/lib/package.json'), kind: 'read' },
          { path: join(root, 'evals/package.json'), kind: 'read' },
          { path: join(root, 'fixture/package.json'), kind: 'read' },
          { path: join(shared, 'package.json'), kind: 'read' },
          { path: join(shared, 's.ts'), kind: 'module' },
          { path: join(shared, 't.ts'), kind: 'module' },
        ].sort((a, b) => (a.path < b.path ? -1 : 1)),
      ],
    })
  })

  test('runs a selection, asking the main process for leases over the channel', async () => {
    const c = fakeChannel()
    startWorker(c.channel)
    const { file, run } = await evalFile(`
const gate = () => ({ limits: { trials: 1 }, rank: { eval: 'e', file: 'f', order: 0, n: 1, cell: 0 } })
registerTest('gated', { mode: 'run', gate }, async (h) => {
  console.log('from gated')
  h.progress({ kind: 'sandbox' })
  h.debug({ phase: 'x' })
})
registerTest('not selected', { mode: 'run' }, async () => { throw new Error('ran') })
`)
    c.send({ t: 'init', run, file, select: [0] })
    await until(() => c.sent.some((m) => m.t === 'request'))
    const request = c.sent.find((m) => m.t === 'request') as { id: string }
    c.send({ t: 'grant', id: request.id })
    await c.exit
    assert.deepEqual(c.types(), [
      'hello',
      'collected',
      'request',
      'result',
      'result',
      'ready',
      'start',
      'log',
      'progress',
      'debug',
      'release',
      'result',
      'done',
    ])
    assert.deepEqual(
      c.sent.filter((m) => m.t === 'result').map((m) => [m.index, m.result.state]),
      [
        [1, 'skipped'],
        [2, 'skipped'],
        [0, 'passed'],
      ],
    )
    assert.equal((c.sent.find((m) => m.t === 'log') as { index?: number }).index, 0)
  })

  test('logs outside a trial go to the file; a record after a timeout follows its result', async () => {
    const c = fakeChannel()
    startWorker(c.channel)
    const { file, run } = await evalFile(`
console.log('at the top')
registerTest('slow', { mode: 'run', timeout: 20 }, async (h) => {
  await new Promise((resolve) => h.signal.addEventListener('abort', resolve))
  await new Promise((resolve) => setTimeout(resolve, 10))
  h.setMeta({ late: true })
})
`)
    c.send({ t: 'init', run, file, select: [0] })
    await c.exit
    assert.deepEqual(
      c.sent.find((m) => m.t === 'log'),
      {
        t: 'log',
        at: (c.sent.find((m) => m.t === 'log') as { at: number }).at,
        stream: 'stdout',
        text: 'at the top\n',
      },
    )
    assert.deepEqual(
      c.sent.find((m) => m.t === 'meta'),
      { t: 'meta', index: 0, meta: { late: true } },
    )
  })

  test('after done, waits for the main process to close the channel before it exits', async () => {
    const c = fakeChannel({ closeAfterDone: false })
    startWorker(c.channel)
    const { file, run } = await evalFile(`registerTest('a', { mode: 'run' }, async () => {})`)
    c.send({ t: 'init', run, file, select: null })
    await until(() => c.sent.some((m) => m.t === 'done'))
    await new Promise((resolve) => setTimeout(resolve, 20))
    assert.deepEqual(c.exits, [])
    c.disconnect()
    await c.exit
    assert.deepEqual(c.exits, [0])
  })

  test("a file that doesn't load reports why, then exits", async () => {
    const c = fakeChannel()
    startWorker(c.channel)
    const { file, run } = await evalFile("throw new Error('boom at import')", { stub: false })
    c.send({ t: 'init', run, file, select: [0] })
    await c.exit
    assert.deepEqual(c.types(), ['hello', 'load-error', 'done'])
    assert.equal((c.sent[1] as { error: { message: string } }).error.message, 'boom at import')
  })

  for (const select of [null, [0]]) {
    test(`an orphan whose file never finishes loading exits at once (select ${JSON.stringify(select)})`, async () => {
      const c = fakeChannel()
      startWorker(c.channel)
      const { file, run } = await evalFile(`
;(globalThis as any).__loading = true
await new Promise(() => {})
registerTest('never', { mode: 'run' }, async () => {})
`)
      c.send({ t: 'init', run, file, select })
      await until(() => (globalThis as { __loading?: boolean }).__loading === true)
      delete (globalThis as { __loading?: boolean }).__loading
      c.disconnect()
      await c.exit
      assert.deepEqual(c.exits, [0])
      assert.deepEqual(c.types(), ['hello'])
    })
  }

  test('an orphan with nothing running exits at once, and unhandled errors are reported', async () => {
    const c = fakeChannel()
    const worker = startWorker(c.channel)
    worker.unhandled(new Error('stray rejection'))
    const sent = c.sent[1] as { t: string; error: { name: string; message: string } }
    assert.deepEqual(
      [sent.t, sent.error.name, sent.error.message],
      ['unhandled', 'Error', 'stray rejection'],
    )
    c.disconnect()
    await c.exit
    assert.deepEqual(c.exits, [0])
  })

  test("points the run's service calls at the main process, and settles each with its reply", async () => {
    const c = fakeChannel()
    startWorker(c.channel)
    assert.ok(hasServiceChannel())
    const local = () => assert.fail('a worker calls the main process, not a local service')
    const ok = callService('machines', { lease: 1 }, local)
    const bad = callService('machines', { lease: 2 }, local)
    const calls = c.sent.filter((m) => m.t === 'call')
    assert.deepEqual(calls, [
      { t: 'call', id: calls[0].id, service: 'machines', body: { lease: 1 } },
      { t: 'call', id: calls[1].id, service: 'machines', body: { lease: 2 } },
    ])
    c.send({ t: 'reply', id: 'unknown', body: 'ignored' })
    c.send({ t: 'reply', id: calls[1].id, error: 'no machine' })
    c.send({ t: 'reply', id: calls[0].id, body: { slot: 0 } })
    assert.deepEqual(await ok, { slot: 0 })
    await assert.rejects(bad, /^Error: no machine$/)
    c.disconnect()
    await c.exit
  })

  test('loads runtime config and suite graders when configPath and hasRuntimeGraders are set', async () => {
    const root = tempDir('worker-graders')
    mkdirSync(join(root, 'evals'), { recursive: true })
    mkdirSync(join(root, 'node_modules'), { recursive: true })
    mkdirSync(join(root, 'sandboxes'), { recursive: true })
    try {
      symlinkSync(pkgRoot, join(root, 'node_modules/reeval'))
    } catch {
      symlinkSync(pkgRoot, join(root, 'node_modules/reeval'), 'junction')
    }
    const configPath = join(root, 'reeval.config.ts')
    writeFileSync(
      configPath,
      `import { defineConfig, defineGrader, defineSuite } from 'reeval'
import { fakeAgent } from 'reeval/agent'
import { fakeSandbox } from 'reeval/sandbox'
const fromCfg = defineGrader('from-cfg', { grade: () => 1 })
const fromSuite = defineGrader('from-suite', { grade: () => 1 })
export default defineConfig({
  agents: fakeAgent(),
  sandbox: fakeSandbox({ dir: new URL('./sandboxes', import.meta.url) }),
  graders: process.env.W_SUITE_ONLY === '1' ? undefined : [fromCfg],
  suites: [defineSuite('extra', { graders: [fromSuite] }), defineSuite('plain', {})],
})
`,
    )
    const file = join(root, 'evals/g.eval.ts')
    writeFileSync(
      file,
      `import { defineEval } from 'reeval'
export default defineEval({ skip: true, async task() {} })
`,
    )

    // 1. Config-only runtime grader (no suite).
    {
      const config = await loadConfig(configPath)
      const c = fakeChannel()
      startWorker(c.channel)
      c.send({
        t: 'init',
        file,
        select: null,
        run: {
          runId: 'w-cfg',
          config,
          configPath,
          stagingDir: join(root, '.reeval/staging/w-cfg'),
          concurrency: 4,
          tags: [],
          suite: null,
        } as RunContext,
      })
      await c.exit
      assert.deepEqual(
        getConfigGraders().map((g) => g.name),
        ['from-cfg'],
      )
    }

    // 2. Suite-only runtime grader (config has none).
    process.env.W_SUITE_ONLY = '1'
    try {
      const config = await loadConfig(configPath)
      const extraSuite = { ...config.suites.extra!, reason: 'flag' as const }
      const plainSuite = { ...config.suites.plain!, reason: 'flag' as const }

      {
        const c = fakeChannel()
        startWorker(c.channel)
        c.send({
          t: 'init',
          file,
          select: null,
          run: {
            runId: 'w-suite',
            config,
            configPath,
            stagingDir: join(root, '.reeval/staging/w-suite'),
            concurrency: 4,
            tags: [],
            suite: extraSuite,
          } as RunContext,
        })
        await c.exit
        assert.deepEqual(
          getConfigGraders().map((g) => g.name),
          ['from-suite'],
        )
      }

      // 3. Suite with no runtime graders (config has none).
      {
        const c = fakeChannel()
        startWorker(c.channel)
        c.send({
          t: 'init',
          file,
          select: null,
          run: {
            runId: 'w-plain',
            config,
            configPath,
            stagingDir: join(root, '.reeval/staging/w-plain'),
            concurrency: 4,
            tags: [],
            suite: plainSuite,
          } as RunContext,
        })
        await c.exit
        assert.deepEqual(getConfigGraders(), [])
      }
    } finally {
      delete process.env.W_SUITE_ONLY
    }
  })
})
