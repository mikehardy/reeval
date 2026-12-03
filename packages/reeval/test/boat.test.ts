// boat() without Docker or a key: preflight's check of the account, a run's cleanup by name prefix
// and a trial's lifecycle, all against the fake Boat API (support/boat.ts) through the Boat SDK.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { symlinkSync } from 'node:fs'
import { type AddressInfo, createServer, type Socket } from 'node:net'
import { join } from 'node:path'
import { after, before, describe, test } from 'node:test'
import { type DockerSession, PNPM_VERSION } from '@reeval/sandbox-docker'
import { fakeAgent } from '../src/agent.ts'
import { helpersFor } from '../src/environment.ts'
import { createBoat as createBoatProvider } from '../src/provider-boat.ts'
import { redactSecrets } from '../src/redact.ts'
import {
  boatCapacity,
  checkBoat,
  firstReachable,
  networkFindings,
  openBoatPool,
  removeRunSandboxes,
  runPrefix,
} from '../src/sandbox/boat.ts'
import { snapshotName, vmImageKey } from '../src/sandbox/boat-images.ts'
import { type HarnessBake, installHarness } from '../src/sandbox/harness-install.ts'
import { sandboxLabels } from '../src/sandbox/labels.ts'
import { project, readRun, runCli, tempDir } from './helpers.ts'
import { type FakeBoat, fakeBoat, NO_ROUTE_IP, unreachableMachines } from './support/boat.ts'
import { boatSandbox as boat, createBoatSandbox as createBoat } from './support/machines.ts'
import { SEEDED_RUN_ID, writeStoppedStaging } from './support/resume.ts'

let api: FakeBoat
before(async () => {
  api = await fakeBoat(unreachableMachines, { maxActive: 4 })
})
after(() => api.close())

/** Runs `body` with this process's environment pointed at `url` (the fake API) under `key`. */
async function pointedAt<T>(
  key: string | undefined,
  body: () => Promise<T>,
  url = api.url,
): Promise<T> {
  const saved = { url: process.env.BOAT_BASE_URL, key: process.env.BOAT_API_KEY }
  process.env.BOAT_BASE_URL = url
  if (key === undefined) delete process.env.BOAT_API_KEY
  else process.env.BOAT_API_KEY = key
  try {
    return await body()
  } finally {
    for (const [name, value] of [
      ['BOAT_BASE_URL', saved.url],
      ['BOAT_API_KEY', saved.key],
    ] as const) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  }
}

/** Creates a sandbox on the fake API as Boat's own client would. */
const create = (name: string, on = api) =>
  fetch(`${on.url}/sandboxes`, {
    method: 'POST',
    headers: { authorization: `Bearer ${on.key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ name, type: 'small' }),
  })

describe("preflight's check of the account", () => {
  test('passes with the key and a machine size the account starts', async () => {
    await pointedAt(api.key, () => checkBoat(boat(), process.cwd()))
  })

  test('names the variable when the key is unset', async () => {
    await assert.rejects(
      pointedAt(undefined, () => checkBoat(boat(), process.cwd())),
      {
        message: /boat\(\) needs a Boat API key in BOAT_API_KEY, which isn't set/,
      },
    )
  })

  test('says Boat refused the key, without printing it', async () => {
    const wrong = 'boat_wrong_key_0123456789'
    const error = await pointedAt(wrong, () => checkBoat(boat(), process.cwd())).catch((e) => e)
    assert.match(
      String(error.message),
      /Boat refused the API key in BOAT_API_KEY: 401 unauthorized/,
    )
    assert.doesNotMatch(String(error.message), new RegExp(wrong))
  })

  test('refuses a machine size the account does not start', async () => {
    await assert.rejects(
      pointedAt(api.key, () => checkBoat(boat({ type: 'large' }), process.cwd())),
      {
        message: /Boat won't start a large machine on this account: not on this plan/,
      },
    )
  })

  test('resolves and redacts a custom key from secret.fromEnv()', async () => {
    const { secret } = helpersFor(process.cwd())
    const custom = createBoatProvider({ apiKey: secret.fromEnv('TEAM_BOAT_PROD') })()
    const descriptor = { ...custom }
    const savedBase = process.env.BOAT_BASE_URL
    const savedDefault = process.env.BOAT_API_KEY
    const savedCustom = process.env.TEAM_BOAT_PROD
    process.env.BOAT_BASE_URL = api.url
    delete process.env.BOAT_API_KEY
    try {
      delete process.env.TEAM_BOAT_PROD
      await assert.rejects(checkBoat(descriptor, process.cwd()), {
        message: /boat\(\) needs a Boat API key in TEAM_BOAT_PROD, which isn't set/,
      })

      process.env.TEAM_BOAT_PROD = api.key
      await checkBoat(descriptor, process.cwd())
      assert.doesNotMatch(redactSecrets(`key=${api.key}`), new RegExp(api.key))

      const wrong = 'custom_boat_secret_9876543210'
      process.env.TEAM_BOAT_PROD = wrong
      const error = await checkBoat(descriptor, process.cwd()).catch((e) => e)
      assert.match(String(error.message), /Boat refused the API key in TEAM_BOAT_PROD: 401/)
      assert.doesNotMatch(String(error.message), new RegExp(wrong))
      assert.doesNotMatch(redactSecrets(`leaked ${wrong}`), new RegExp(wrong))
    } finally {
      for (const [k, v] of [
        ['BOAT_BASE_URL', savedBase],
        ['BOAT_API_KEY', savedDefault],
        ['TEAM_BOAT_PROD', savedCustom],
      ] as const) {
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
      }
    }

    assert.throws(
      () =>
        createBoatProvider({
          apiKey: secret.fromEnv('TEAM_BOAT_PROD', { hosts: ['api.example.com'] }) as never,
        }),
      /createBoat\(\{ apiKey \}\) takes secret\.fromEnv\('<HOST_VARIABLE>'\)/,
    )
    assert.throws(
      () => createBoatProvider({ apiKey: 'boat_literal_key' as never }),
      /takes the host variable that holds the key, never the key/,
    )
  })
})

describe("a run's cleanup", () => {
  test("deletes the run's sandboxes under its prefix, and nobody else's", async () => {
    const mine = runPrefix(boat(), 'run-a')
    const theirs = runPrefix(boat(), 'run-b')
    const team = runPrefix(createBoat({ prefix: 'team' })(), 'run-a')
    for (const name of [`${mine}aaaaaa`, `${mine}bbbbbb`, `${theirs}cccccc`, `${team}dddddd`]) {
      assert.equal((await create(name)).status, 201)
    }
    await pointedAt(api.key, () => removeRunSandboxes('run-a', [boat(), boat({ type: 'small' })]))
    assert.deepEqual(api.live().sort(), [`${theirs}cccccc`, `${team}dddddd`].sort())
    await pointedAt(api.key, () => removeRunSandboxes('run-b', [boat()]))
    await pointedAt(api.key, () => removeRunSandboxes('run-a', [createBoat({ prefix: 'team' })()]))
    assert.deepEqual(api.live(), [])
  })

  test('gives up on an API that never answers', { timeout: 60_000 }, async () => {
    const held: Socket[] = []
    const silent = createServer((socket) => held.push(socket))
    await new Promise<void>((resolve) => silent.listen(0, '127.0.0.1', resolve))
    const url = `http://127.0.0.1:${(silent.address() as AddressInfo).port}`
    try {
      await pointedAt(api.key, () => removeRunSandboxes('run-a', [boat()]), url)
    } finally {
      for (const socket of held) socket.destroy()
      silent.close()
    }
  })
})

describe("reaching a sandbox's SSH server", () => {
  const servers: Array<{ close(): void }> = []
  after(() => {
    for (const s of servers) s.close()
  })
  /** A port on 127.0.0.1 that greets as sshd does, or accepts and says nothing. */
  async function listen(greets: boolean, port = 0): Promise<number> {
    const sockets: Socket[] = []
    const server = createServer((socket) => {
      sockets.push(socket)
      socket.on('error', () => {})
      if (greets) socket.write('SSH-2.0-OpenSSH_9.6\r\n')
    })
    await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve))
    servers.push({
      close: () => {
        for (const s of sockets) s.destroy()
        server.close()
      },
    })
    return (server.address() as AddressInfo).port
  }
  /** A port nothing listens on, for now. */
  async function closedPort(): Promise<number> {
    const server = createServer()
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    await new Promise<void>((resolve) => server.close(() => resolve()))
    return port
  }
  const at = (port: number, via: 'machine address' | 'public endpoint') =>
    ({ host: '127.0.0.1', port, via }) as const
  const quick = { probeMs: 500, reachMs: 0 }

  test("names the Boat network policy that stops SSH or the VM's own traffic", () => {
    const open = { mode: 'open', allow: [], inbound: 'open', inboundAllow: [] }
    const findings = (net: Partial<typeof open>, caller: string | null) =>
      networkFindings({ ...open, ...net }, 'the default environment, base', caller, 'base').map(
        (f) => `${f.side} ${f.status}`,
      )
    assert.deepEqual(findings({}, null), [])
    const locked = { inbound: 'boat-only', inboundAllow: ['192.0.43.0/24', '2001:500:88:200::/64'] }
    assert.deepEqual(findings(locked, '192.0.43.7'), [], 'a listed range lets this host in')
    assert.deepEqual(findings(locked, '2001:500:88:200::9'), [])
    assert.deepEqual(
      findings(locked, '198.51.100.7'),
      ['inbound warn'],
      'SSH may come from the listed IPv6 range',
    )
    assert.deepEqual(findings({ ...locked, inboundAllow: ['192.0.43.0/24'] }, '198.51.100.7'), [
      'inbound fail',
    ])
    assert.deepEqual(findings(locked, null), ['inbound warn'], "Boat didn't say who this host is")
    assert.deepEqual(findings({ inbound: 'boat-only' }, null), ['inbound fail'], 'an empty list')
    assert.deepEqual(findings({ mode: 'deny' }, null), ['outbound warn'])
    const [allow] = networkFindings(
      { ...open, mode: 'allow', allow: ['github.com'] },
      'the default environment, base',
      null,
      'base',
    )
    assert.match(allow?.summary ?? '', /allows outbound traffic only to github\.com/)
    assert.match(allow?.fix ?? '', /boat env set base --network allow/)
  })

  test('takes the machine address when both greet', async () => {
    const routes = [
      at(await listen(true), 'machine address'),
      at(await listen(true), 'public endpoint'),
    ]
    assert.deepEqual(await firstReachable(routes, quick), { route: routes[0] })
  })

  test('falls back to the endpoint when the machine address has no route from here', async () => {
    const endpoint = at(await listen(true), 'public endpoint')
    const started = Date.now()
    const reached = await firstReachable(
      [{ host: NO_ROUTE_IP, port: 22, via: 'machine address' }, endpoint],
      quick,
    )
    assert.deepEqual(reached, { route: endpoint })
    assert.ok(Date.now() - started < 2_000, 'one short probe, at most')
  })

  test('falls back when the machine address takes the connection and never greets', async () => {
    const endpoint = at(await listen(true), 'public endpoint')
    const reached = await firstReachable(
      [at(await listen(false), 'machine address'), endpoint],
      quick,
    )
    assert.deepEqual(reached, { route: endpoint })
  })

  test('waits for a VM whose sshd greets late on the only route this host reaches', async () => {
    const port = await closedPort()
    setTimeout(() => void listen(true, port), 1_200)
    const preferred = at(port, 'machine address')
    const reached = await firstReachable([preferred, at(await listen(false), 'public endpoint')], {
      probeMs: 300,
      reachMs: 10_000,
    })
    assert.deepEqual(reached, { route: preferred })
  })

  test('names every route and why it failed once the VM has had its time', async () => {
    const refused = await closedPort()
    const silent = await listen(false)
    const reached = await firstReachable(
      [at(refused, 'machine address'), at(silent, 'public endpoint')],
      quick,
    )
    assert.deepEqual(reached, {
      why: `127.0.0.1:${refused} (machine address): ECONNREFUSED; 127.0.0.1:${silent} (public endpoint): no SSH greeting in 0.5s`,
    })
  })
})

describe("installing a harness's CLI in a new VM", () => {
  const bake = (pnpm: boolean): HarnessBake => ({
    label: 'x-1',
    kind: 'x',
    name: 'the x CLI',
    pnpm,
    recipe: async () => '',
    install: async (session) => {
      await session.run({ command: 'install-x' })
      return '1.0'
    },
  })
  const recording = (exitCode = 0) => {
    const commands: string[] = []
    const session = {
      async run(o: { command: string }) {
        commands.push(o.command)
        return { exitCode: o.command === 'install-x' ? 0 : exitCode, stdout: '', stderr: 'E404' }
      },
    } as unknown as DockerSession
    return { session, commands }
  }

  test("puts reeval's pinned pnpm in npm's global prefix first, as the session's user", async () => {
    const { session, commands } = recording()
    assert.equal(await installHarness(session, bake(true)), '1.0')
    assert.deepEqual(commands, [
      `npm install --global --no-fund --no-audit pnpm@${PNPM_VERSION} && pnpm --version`,
      'install-x',
    ])
  })

  test('skips pnpm for a bake that asks for none, and stops at a failed pnpm', async () => {
    const none = recording()
    await installHarness(none.session, bake(false))
    assert.deepEqual(none.commands, ['install-x'])
    const failed = recording(1)
    await assert.rejects(installHarness(failed.session, bake(true)), {
      message: `npm install pnpm@${PNPM_VERSION} exited 1: E404`,
    })
    assert.equal(failed.commands.length, 1)
  })
})

describe('--resume of a stopped run', () => {
  // Machines that never start fail the resumed trial at once, which is all these need of it.
  let down: FakeBoat
  before(async () => {
    down = await fakeBoat(
      async () => {
        throw new Error('no machine')
      },
      { maxActive: 4 },
    )
  })
  after(() => down.close())

  const evalFile = `
import { defineEval } from 'reeval'
export default defineEval({
  async task(c) {
    await c.exec('true')
  },
})
`
  const config = (provider: string) => `
import { defineConfig } from 'reeval'
import { fakeAgent } from 'reeval/agent'
import { createBoat } from 'reeval/provider/boat'
export default defineConfig({
  agents: fakeAgent({ script: [[{ exec: 'true' }]] }),
  provider: ${provider},
  egress: 'allow-all',
})
`

  /**
   * Resumes a stopped run that left a VM named `left` on the fake API: the calls the resume
   * made, and where among them it deleted that VM.
   */
  async function resume(name: string, files: Record<string, string>, left: string) {
    const p = await project(name, files)
    writeStoppedStaging(p.dir, SEEDED_RUN_ID)
    const made = await create(left, down)
    assert.equal(made.status, 201)
    const { sandbox } = (await made.json()) as { sandbox: { id: string } }
    down.requests.length = 0
    const r = await runCli(p.dir, ['run', '--resume', SEEDED_RUN_ID], {
      env: { BOAT_BASE_URL: down.url, BOAT_API_KEY: down.key },
    })
    assert.equal(r.code, 3, r.stdout + r.stderr)
    assert.deepEqual(down.live(), [])
    const calls = down.requests.map((q) => q.call)
    const deleted = calls.indexOf(`DELETE /sandboxes/${sandbox.id}`)
    assert.ok(deleted >= 0, calls.join('\n'))
    assert.ok(deleted < calls.indexOf('POST /sandboxes'), calls.join('\n'))
    return { calls, deleted }
  }

  test("deletes the config's Boat VMs it left before reading the account's capacity", async () => {
    const left = `${runPrefix(boat(), SEEDED_RUN_ID)}dead00`
    const { calls, deleted } = await resume(
      'boat-resume-config',
      { 'reeval.config.ts': config('createBoat()()'), 'evals/a.eval.ts': evalFile },
      left,
    )
    assert.ok(deleted < calls.indexOf('GET /limits'), calls.join('\n'))
  })

  test("deletes a profile's Boat VMs it left before any trial starts", async () => {
    const left = `${runPrefix(createBoat({ prefix: 'own' })(), SEEDED_RUN_ID)}dead00`
    await resume(
      'boat-resume-profile',
      {
        'reeval.config.ts': config("createBoat({ prefix: 'own' })()"),
        'evals/a.eval.ts': evalFile,
      },
      left,
    )
  })
})

describe("the account's capacity", () => {
  test('is the free machines times trialsPerMachine, capped by maxConcurrent', async () => {
    const at = (o: Parameters<typeof boat>[0]) => pointedAt(api.key, () => boatCapacity(boat(o)))
    assert.deepEqual(await at({}), { machines: 4, trials: 4 })
    assert.deepEqual(await at({ trialsPerMachine: 3 }), { machines: 4, trials: 12 })
    assert.deepEqual(await at({ trialsPerMachine: 3, maxConcurrent: 5 }), {
      machines: 4,
      trials: 5,
    })
    // Without the limits, the pool runs one machine, so the run runs no more than it holds.
    assert.deepEqual(
      await pointedAt('boat_wrong', () => boatCapacity(boat({ trialsPerMachine: 2 }))),
      { machines: 1, trials: 2 },
    )
  })
  test("a pool's own cap is maxConcurrent's machines, under the account's free ones", async () => {
    const open = (o: Parameters<typeof boat>[0]) =>
      pointedAt(api.key, () => openBoatPool(boat(o), { runId: 'run', root: process.cwd() }))
    const plain = await open({})
    assert.equal(plain.options.limits.machines, 4)
    assert.equal(plain.options.machines, undefined, 'the account caps it alone')
    const capped = await open({ trialsPerMachine: 2, maxConcurrent: 3 })
    assert.equal(capped.options.limits.machines, 4)
    assert.equal(capped.options.machines, 2)
  })
})

describe('a trial on a sandbox it cannot reach', () => {
  const files = {
    'reeval.config.ts': `
import { defineConfig } from 'reeval'
import { fakeAgent } from 'reeval/agent'
import { boat } from 'reeval/provider/boat'
export default defineConfig({
  agents: fakeAgent({ script: [[{ exec: 'true' }]] }),
  provider: boat(),
  egress: 'allow-all',
})
`,
    'evals/a.eval.ts': `
import { defineEval } from 'reeval'
export default defineEval({
  async task(c) {
    await c.exec('true')
  },
})
`,
  }

  test('fails as infra, and its sandbox is deleted', async () => {
    const p = await project('boat-unreachable', files)
    // reeval's image is saved already, so the trial's own machine is the first to start.
    const harness = fakeAgent({ script: [[{ exec: 'true' }]] })
    const { key } = await vmImageKey({}, harness, { root: p.dir })
    const saved = snapshotName('reeval', key)
    api.snapshots.set(saved, { name: saved, status: 'ready', sourceSandboxId: 'bx_seed', polls: 0 })
    api.requests.length = 0
    api.network = { mode: 'open', inbound: 'boat-only', inboundAllow: ['192.0.43.0/24'] }
    api.callerAddress = '198.51.100.7'
    const r = await runCli(p.dir, ['run'], {
      env: {
        BOAT_BASE_URL: api.url,
        BOAT_API_KEY: api.key,
        REEVAL_SANDBOX_LABELS: 'sweep-job=job_42, owner=ci',
      },
      timeoutMs: 90_000,
    }).finally(() => {
      api.network = null
      api.callerAddress = null
    })
    assert.equal(r.code, 3, r.stdout + r.stderr)
    assert.match(
      r.stdout + r.stderr,
      /Boat's network policy on sandbox \S+ is inbound boat-only, and its inbound list doesn't have this host's address, 198\.51\.100\.7, so this host can't reach the VMs over SSH: add this host's public IPv4 and IPv6 addresses/,
    )
    const { evals } = readRun(p.dir)
    assert.equal(evals[0]?.error?.kind, 'infra', JSON.stringify(evals[0]?.error))
    assert.match(
      r.stdout + r.stderr,
      new RegExp(
        `is up, but this host can't reach its SSH server: \\[${NO_ROUTE_IP}\\]:22 \\(machine address\\): [^;]+; 127\\.0\\.0\\.1:1 \\(public endpoint\\): ECONNREFUSED`,
      ),
    )
    assert.deepEqual(api.live(), [])
    const created = api.requests.find((q) => q.call === 'POST /sandboxes')
    assert.ok(created, api.requests.map((q) => q.call).join('\n'))
    const name = String(created.body?.name)
    assert.match(name, /^reeval-[0-9a-f]{8}-[0-9a-f]{6}$/)
    assert.equal(created.idempotencyKey, name, 'a retried create makes one sandbox')
    assert.equal(created.body?.noEnv, true)
    assert.equal(created.body?.snapshots, false, 'a stopped sandbox is erased, not kept')
    assert.ok(Number(created.body?.ttlSeconds) > 600, 'the TTL outlasts the trial')
    assert.deepEqual(created.body?.labels, {
      'sweep-job': 'job_42',
      owner: 'ci',
      'reeval-prefix': 'reeval',
      'reeval-run': name.split('-')[1],
    })
    assert.ok(api.requests.some((q) => /^POST \/sandboxes\/bx_\w+\/sshkey$/.test(q.call)))
    assert.ok(api.requests.some((q) => /^DELETE \/sandboxes\/bx_\w+$/.test(q.call)))
    assert.doesNotMatch(r.stdout + r.stderr, new RegExp(api.key))
  })

  test('stops the run with exit 2, before any VM, when the host has no OpenSSH', async () => {
    const p = await project('boat-no-ssh', files)
    const bin = tempDir('no-ssh')
    for (const tool of ['git', 'sh']) {
      const found = spawnSync('sh', ['-c', `command -v ${tool}`], { encoding: 'utf8' })
      symlinkSync(found.stdout.trim(), join(bin, tool))
    }
    api.requests.length = 0
    const r = await runCli(p.dir, ['run'], {
      env: { BOAT_BASE_URL: api.url, BOAT_API_KEY: api.key, PATH: bin },
    })
    assert.equal(r.code, 2, r.stdout + r.stderr)
    assert.match(r.stdout + r.stderr, /boat\(\) runs every command over SSH, and there's no ssh/)
    assert.ok(!api.requests.some((q) => q.call === 'POST /sandboxes'), 'no VM was started')
  })

  test('stops the run with exit 2 naming the variable when the key is unset', async () => {
    const p = await project('boat-no-key', files)
    const r = await runCli(p.dir, ['run'], { env: { BOAT_BASE_URL: api.url } })
    assert.equal(r.code, 2, r.stdout + r.stderr)
    assert.match(r.stdout + r.stderr, /BOAT_API_KEY/)
  })

  test('stops the run with exit 2, before any VM, on labels Boat would refuse', async () => {
    const p = await project('boat-bad-labels', files)
    api.requests.length = 0
    const r = await runCli(p.dir, ['run'], {
      env: { BOAT_BASE_URL: api.url, BOAT_API_KEY: api.key, REEVAL_SANDBOX_LABELS: 'reeval-run=x' },
    })
    assert.equal(r.code, 2, r.stdout + r.stderr)
    assert.match(
      r.stdout + r.stderr,
      /REEVAL_SANDBOX_LABELS has "reeval-run=x": keys starting reeval- are reeval's own/,
    )
    assert.ok(!api.requests.some((q) => q.call === 'POST /sandboxes'), 'no VM was started')
  })
})

describe('REEVAL_SANDBOX_LABELS', () => {
  const parse = (value: string) => sandboxLabels({ REEVAL_SANDBOX_LABELS: value })

  test('is key=value pairs separated by commas, an empty value allowed', () => {
    assert.deepEqual(parse(''), {})
    assert.deepEqual(parse(' a=1 , team/b.c_d-e = x y ,empty='), {
      a: '1',
      'team/b.c_d-e': 'x y',
      empty: '',
    })
  })

  test("refuses what Boat would, and keys that would replace reeval's", () => {
    for (const [value, why] of [
      ['a', /each label is key=value/],
      ['-a=1', /a key is 1 to 63 letters/],
      [`${'k'.repeat(64)}=1`, /a key is 1 to 63 letters/],
      ['reeval-prefix=x', /keys starting reeval- are reeval's own/],
      ['a=1,a=2', /a is set twice/],
      [`a=${'v'.repeat(257)}`, /a value is at most 256 bytes/],
      [Array.from({ length: 19 }, (_, i) => `k${i}=v`).join(','), /more than 18 labels/],
    ] as const) {
      assert.throws(() => parse(value), { message: why }, value)
    }
  })
})
