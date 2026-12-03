// Unit tests for the Vercel Sandbox provider: options, validation, auth, project auto-creation,
// region failover, 429 retries, pooled snapshot caching, cleanup, and doctor checks.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, test } from 'node:test'
import { fakeAgent } from '../src/agent.ts'
import { neededCredentials } from '../src/config.ts'
import { helpersFor } from '../src/environment.ts'
import { createVercel, vercel } from '../src/provider-vercel.ts'
import { redactSecrets } from '../src/redact.ts'
import { vercelProvider } from '../src/sandbox/providers.ts'
import {
  checkVercel,
  clearVercelCaches,
  isNodeTooOldForVercel,
  openVercelPool,
  prepareVercel,
  removeRunSandboxes,
  resolveVercelAuth,
  setVercelFetch,
  vercelCapacity,
  vercelDoctor,
  vercelRunPrefix,
  vercelRunTags,
} from '../src/sandbox/vercel.ts'
import { resolveVercelPath } from '../src/sandbox/vercel-session.ts'
import type { ResolvedConfig, VercelSandboxDescriptor } from '../src/types.ts'
import { fakeVercel } from './support/vercel.ts'

const { secret } = helpersFor(process.cwd())
const fromEnv = (from: string) => secret.fromEnv(from)
const oldNode = isNodeTooOldForVercel() && '@vercel/sandbox requires Node >= 22.19'

const savedEnv = {
  token: process.env.VERCEL_TOKEN,
  teamId: process.env.VERCEL_TEAM_ID,
  projectId: process.env.VERCEL_PROJECT_ID,
  oidc: process.env.VERCEL_OIDC_TOKEN,
}

function restoreEnv() {
  for (const [k, v] of [
    ['VERCEL_TOKEN', savedEnv.token],
    ['VERCEL_TEAM_ID', savedEnv.teamId],
    ['VERCEL_PROJECT_ID', savedEnv.projectId],
    ['VERCEL_OIDC_TOKEN', savedEnv.oidc],
  ] as const) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
}

afterEach(() => {
  setVercelFetch(undefined)
  clearVercelCaches()
  restoreEnv()
})

describe('vercel() and createVercel() options', () => {
  test('defaults and valid sizing/region/pooling options', () => {
    assert.deepEqual(vercel(), {
      kind: 'vercel',
      prefix: 'reeval',
    })
    assert.deepEqual(
      vercel({
        vcpus: 4,
        region: 'iad1',
        failoverRegions: ['sfo1', 'fra1'],
        maxConcurrent: 6,
        reuse: true,
        trialsPerMachine: 2,
      }),
      {
        kind: 'vercel',
        prefix: 'reeval',
        vcpus: 4,
        region: 'iad1',
        failoverRegions: ['sfo1', 'fra1'],
        maxConcurrent: 6,
        reuse: true,
        trialsPerMachine: 2,
      },
    )
    const custom = createVercel({
      token: fromEnv('MY_VERCEL_TOKEN'),
      teamId: 'team_custom',
      projectId: 'prj_custom',
      prefix: 'ci-eval',
    })
    assert.deepEqual(custom({ vcpus: 1 }), {
      kind: 'vercel',
      token: { kind: 'secret', from: 'MY_VERCEL_TOKEN' },
      teamId: 'team_custom',
      projectId: 'prj_custom',
      prefix: 'ci-eval',
      vcpus: 1,
    })
  })

  test('validates vcpus (1 or even 2..32)', () => {
    for (const ok of [1, 2, 4, 8, 16, 32] as const) {
      assert.equal(vercel({ vcpus: ok }).vcpus, ok)
    }
    for (const bad of [0, 3, 5, 34, -2, 1.5]) {
      assert.throws(
        () => vercel({ vcpus: bad as never }),
        /vcpus.*1 or an even number from 2 to 32/,
      )
    }
  })

  test('validates trialsPerMachine, maxConcurrent, regions, prefix, and gives helpful hints', () => {
    assert.throws(() => vercel({ trialsPerMachine: 0 }), /trialsPerMachine/)
    assert.throws(() => vercel({ trialsPerMachine: 9 }), /trialsPerMachine/)
    assert.throws(() => vercel({ maxConcurrent: 0 }), /maxConcurrent/)
    assert.throws(() => vercel({ region: 'BAD REGION' }), /region/)
    assert.throws(() => vercel({ failoverRegions: [] }), /failoverRegions/)
    assert.throws(() => vercel({ failoverRegions: [''] }), /failoverRegions/)
    assert.throws(
      () => vercel({ region: 'iad1', failoverRegions: ['iad1'] }),
      /failoverRegions.*repeats region/,
    )
    assert.throws(() => vercel({ failoverRegions: ['sfo1', 'sfo1'] }), /failoverRegions.*repeats/)
    assert.throws(() => createVercel({ prefix: 'Bad_Prefix' }), /prefix/)
    assert.throws(() => vercel({ slotsPerMachine: 2 } as never), /Did you mean "trialsPerMachine"/)
    assert.throws(() => vercel({ concurrency: 4 } as never), /Did you mean "maxConcurrent"/)
    assert.throws(() => createVercel({ apiKey: fromEnv('K') } as never), /Did you mean "token"/)
  })
})

describe('helpers and Node version floor', () => {
  test('isNodeTooOldForVercel checks >= 22.19', () => {
    assert.equal(isNodeTooOldForVercel('22.16.0'), true)
    assert.equal(isNodeTooOldForVercel('22.18.9'), true)
    assert.equal(isNodeTooOldForVercel('22.19.0'), false)
    assert.equal(isNodeTooOldForVercel('24.0.0'), false)
    assert.equal(isNodeTooOldForVercel('20.19.0'), true)
    assert.equal(isNodeTooOldForVercel('v22.19.1'), false)
  })

  test('checkVercel, prepareVercel, and openVercelPool refuse Node < 22.19 before loading the SDK', {
    skip: !isNodeTooOldForVercel() && 'running on Node >= 22.19',
  }, async () => {
    await assert.rejects(() => checkVercel(vercel(), process.cwd(), false), /Node >= 22\.19/)
    await assert.rejects(
      () =>
        prepareVercel(vercel(), fakeAgent(), {
          root: process.cwd(),
          signal: AbortSignal.timeout(5_000),
          log: () => {},
          retry: (step) => step(),
        }),
      /Node >= 22\.19/,
    )
    await assert.rejects(
      () => openVercelPool(vercel(), { runId: 'run-old-node', root: process.cwd() }),
      /Node >= 22\.19/,
    )
  })

  test('resolveVercelPath expands ~ and ~/ against the agent home', () => {
    assert.equal(resolveVercelPath('~', '/workspace', '/home/reeval'), '/home/reeval')
    assert.equal(
      resolveVercelPath('~/.config/a.json', '/workspace', '/home/reeval'),
      '/home/reeval/.config/a.json',
    )
    assert.equal(
      resolveVercelPath('sub/file.txt', '/workspace', '/home/reeval'),
      '/workspace/sub/file.txt',
    )
    assert.equal(resolveVercelPath('/etc/hosts', '/workspace', '/home/reeval'), '/etc/hosts')
  })

  test('vercelCapacity reflects maxConcurrent and trialsPerMachine', async () => {
    assert.equal(await vercelCapacity(vercel()), null)
    assert.deepEqual(await vercelCapacity(vercel({ maxConcurrent: 5 })), { machines: 5, trials: 5 })
    assert.deepEqual(await vercelCapacity(vercel({ maxConcurrent: 5, trialsPerMachine: 2 })), {
      machines: 3,
      trials: 5,
    })
  })

  test('neededCredentials reports explicit token/teamId and optional local auth', () => {
    const config = {
      agents: [],
      judge: {},
      decide: {},
      env: {},
      suites: {},
    } as unknown as ResolvedConfig
    const explicit = neededCredentials(config, {
      harnesses: [],
      sandboxes: [createVercel({ token: fromEnv('CI_VERCEL_TOKEN') })()],
    })
    assert.ok(explicit.some((c) => c.names.includes('CI_VERCEL_TOKEN')))
    assert.ok(explicit.some((c) => c.names.includes('VERCEL_TEAM_ID')))

    const localDefault = neededCredentials(config, {
      harnesses: [],
      sandboxes: [vercel()],
    })
    assert.deepEqual(localDefault, [])
  })
})

describe('auth and project auto-creation', () => {
  test('auto-creates reeval-sandbox project when VERCEL_PROJECT_ID is omitted and caches it', async () => {
    const fake = fakeVercel({ runtime: 'local', missingProjectInitially: true })
    setVercelFetch(fake.fetch)
    try {
      const env = { VERCEL_TOKEN: fake.token, VERCEL_TEAM_ID: fake.teamId }
      const first = await resolveVercelAuth(vercel(), env)
      assert.equal(first.mode, 'token')
      assert.equal(first.credentials.token, fake.token)
      assert.equal(first.credentials.teamId, fake.teamId)
      assert.ok(first.credentials.projectId?.startsWith('prj_auto_'))
      assert.deepEqual(fake.projectsCreated(), ['reeval-sandbox'])

      const second = await resolveVercelAuth(vercel(), env)
      assert.equal(second.credentials.projectId, first.credentials.projectId)
      assert.equal(fake.projectsCreated().length, 1, 'second resolution hits cache')
    } finally {
      await fake.close()
    }
  })

  test('refuses VERCEL_TOKEN without VERCEL_TEAM_ID', async () => {
    await assert.rejects(
      () => resolveVercelAuth(vercel(), { VERCEL_TOKEN: 'vrc_abc' }),
      /VERCEL_TEAM_ID/,
    )
  })

  test('refuses missing explicit createVercel({ token }) secret', async () => {
    const custom = createVercel({ token: secret.fromEnv('CUSTOM_VERCEL_TOKEN') })()
    await assert.rejects(() => resolveVercelAuth(custom, {}), /CUSTOM_VERCEL_TOKEN/)
  })

  test('resolves and redacts a custom token from secret.fromEnv()', async () => {
    const custom = createVercel({
      token: secret.fromEnv('TEAM_VERCEL_PROD'),
      teamId: 'team_custom',
      projectId: 'prj_custom',
    })()
    const raw = 'custom_vercel_value_9876543210'
    const resolved = await resolveVercelAuth(custom, { TEAM_VERCEL_PROD: raw })
    assert.equal(resolved.mode, 'token')
    assert.equal(resolved.tokenVar, 'TEAM_VERCEL_PROD')
    assert.equal(resolved.credentials.token, raw)
    assert.equal(resolved.credentials.teamId, 'team_custom')
    assert.equal(resolved.credentials.projectId, 'prj_custom')
    assert.doesNotMatch(redactSecrets(`token=${raw}`), new RegExp(raw))

    assert.throws(
      () =>
        createVercel({
          token: secret.fromEnv('TEAM_VERCEL_PROD', { hosts: ['api.vercel.com'] }) as never,
        }),
      /createVercel\(\{ token \}\) takes secret\.fromEnv\('<HOST_VARIABLE>'\)/,
    )
    assert.throws(
      () => createVercel({ token: 'vrc_literal_token' as never }),
      /takes the host variable that holds the token, never the token/,
    )
  })

  test('falls back to OIDC/CLI auth when VERCEL_TOKEN is unset and no explicit token is configured', async () => {
    const res = await resolveVercelAuth(vercel(), {})
    assert.equal(res.mode, 'oidc-or-cli')
    assert.equal(res.credentials.token, undefined)
  })

  test('refuses VERCEL_TOKEN with whitespace or control characters', async () => {
    await assert.rejects(
      () => resolveVercelAuth(vercel(), { VERCEL_TOKEN: 'vrc_abc\n', VERCEL_TEAM_ID: 'team_1' }),
      /VERCEL_TOKEN has whitespace or a control character/,
    )
  })

  test('checkVercel offline mode does not make network calls or auto-create a project', {
    skip: oldNode,
  }, async () => {
    let calls = 0
    setVercelFetch(async () => {
      calls++
      throw new Error('offline check must not touch the network')
    })
    process.env.VERCEL_TOKEN = 'vrc_offline_test'
    process.env.VERCEL_TEAM_ID = 'team_offline'
    delete process.env.VERCEL_PROJECT_ID
    await checkVercel(vercel(), process.cwd(), false)
    assert.equal(calls, 0)
  })

  test('deduplicates concurrent ensureSandboxProject calls and recovers from HTTP 409', async () => {
    let getCount = 0
    let postCount = 0
    setVercelFetch(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      const method = (init?.method ?? 'GET').toUpperCase()
      if (method === 'GET' && url.includes('/v2/projects/reeval-sandbox')) {
        getCount++
        if (getCount === 1)
          return new Response(JSON.stringify({ error: 'not found' }), { status: 404 })
        return new Response(JSON.stringify({ id: 'prj_raced_409' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (method === 'POST' && url.includes('/v11/projects')) {
        postCount++
        return new Response(JSON.stringify({ error: 'already exists' }), { status: 409 })
      }
      return new Response('unexpected', { status: 500 })
    })
    const env = { VERCEL_TOKEN: 'vrc_race_token', VERCEL_TEAM_ID: 'team_race' }
    const [a, b] = await Promise.all([
      resolveVercelAuth(vercel(), env),
      resolveVercelAuth(vercel(), env),
    ])
    assert.equal(a.credentials.projectId, 'prj_raced_409')
    assert.equal(b.credentials.projectId, 'prj_raced_409')
    assert.equal(postCount, 1, 'in-flight project lookup is deduplicated')
  })

  test('checkVercel reports 401 token refusal as a UsageError', { skip: oldNode }, async () => {
    const fake = fakeVercel({ runtime: 'local' })
    setVercelFetch(fake.fetch)
    process.env.VERCEL_TOKEN = 'vrc_wrong'
    process.env.VERCEL_TEAM_ID = fake.teamId
    process.env.VERCEL_PROJECT_ID = fake.projectId
    try {
      await assert.rejects(
        () => checkVercel(vercel(), process.cwd(), true),
        /Vercel refused the credentials/,
      )
    } finally {
      await fake.close()
    }
  })
})

describe('region failover, 429 retries, pooled snapshot caching, and cleanup', () => {
  test('fails over across failoverRegions on 503 capacity errors and retries 429 with Retry-After', {
    skip: oldNode,
  }, async () => {
    const fake = fakeVercel({
      runtime: 'local',
      capacityFailRegions: ['iad1'],
      rateLimitCreates: 1,
    })
    setVercelFetch(fake.fetch)
    process.env.VERCEL_TOKEN = fake.token
    process.env.VERCEL_TEAM_ID = fake.teamId
    process.env.VERCEL_PROJECT_ID = fake.projectId
    const root = mkdtempSync(join(tmpdir(), 'reeval-vercel-unit-'))
    try {
      const desc = vercel({
        region: 'iad1',
        failoverRegions: ['sfo1'],
        trialsPerMachine: 2,
      })
      const handle = await prepareVercel(desc, fakeAgent(), {
        root,
        signal: AbortSignal.timeout(30_000),
        log: () => {},
        retry: (step) => step(),
      })
      assert.ok(handle && typeof handle === 'object' && 'base' in handle)
      const base = handle as {
        base: { provider: string; snapshot: string; region?: string; built: boolean }
        region?: string
      }
      assert.equal(base.base.provider, 'vercel')
      assert.equal(base.region, 'sfo1')
      assert.equal(base.base.region, 'sfo1')
      assert.equal(base.base.built, true)
      assert.equal(fake.snapshots().length, 1)

      // Second prepare hits the cached snapshot rather than building again and preserves its region.
      const warm = await prepareVercel(desc, fakeAgent(), {
        root,
        signal: AbortSignal.timeout(30_000),
        log: () => {},
        retry: (step) => step(),
      })
      const warmBase = warm as {
        base: { snapshot: string; region?: string; built: boolean }
        region?: string
      }
      assert.equal(warmBase.base.snapshot, base.base.snapshot)
      assert.equal(warmBase.base.region, 'sfo1')
      assert.equal(warmBase.region, 'sfo1')
      assert.equal(warmBase.base.built, false)
      assert.equal(fake.snapshots().length, 1)
    } finally {
      rmSync(root, { recursive: true, force: true })
      await fake.close()
    }
  })

  test('openVercelPool + removeRunSandboxes cleans only the target run', {
    skip: oldNode,
  }, async () => {
    const fake = fakeVercel({ runtime: 'local' })
    setVercelFetch(fake.fetch)
    process.env.VERCEL_TOKEN = fake.token
    process.env.VERCEL_TEAM_ID = fake.teamId
    process.env.VERCEL_PROJECT_ID = fake.projectId
    try {
      const desc: VercelSandboxDescriptor = vercel({ vcpus: 4, trialsPerMachine: 2 })
      const runA = 'run-alpha'
      const runB = 'run-beta'
      // Create one sandbox per run via the fake REST endpoint directly through the pool API.
      const poolA = await openVercelPool(desc, { runId: runA, root: process.cwd() })
      const poolB = await openVercelPool(desc, { runId: runB, root: process.cwd() })
      const mA = await poolA.provider.start(AbortSignal.timeout(30_000), 300)
      const mB = await poolB.provider.start(AbortSignal.timeout(30_000), 300)
      assert.ok(mA.id.startsWith(vercelRunPrefix(desc, runA)))
      assert.ok(mB.id.startsWith(vercelRunPrefix(desc, runB)))
      assert.equal(vercelRunTags(desc, runA)['reeval-run'], runA)
      assert.equal(fake.live().length, 2)

      await removeRunSandboxes(runA, [desc])
      assert.deepEqual(fake.live(), [mB.id])

      await poolB.provider.remove(mB.id)
      assert.deepEqual(fake.live(), [])
    } finally {
      await fake.close()
    }
  })

  test('vercelProvider().key supports oracle agents (TargetHarness)', () => {
    const provider = vercelProvider()
    const desc = vercel({ trialsPerMachine: 2 })
    const oracleAgent = { harness: 'fake' as const, id: 'oracle:base' }
    const fakeKey = JSON.parse(provider.key(desc, fakeAgent())) as { harness: string }
    const oracleKey = JSON.parse(provider.key(desc, oracleAgent)) as { harness: string }
    assert.equal(fakeKey.harness, 'cursor')
    assert.equal(oracleKey.harness, 'oracle')
  })

  test('prepareVercel supports oracle agents (TargetHarness)', { skip: oldNode }, async () => {
    const desc = vercel({ trialsPerMachine: 2 })
    const oracleAgent = { harness: 'fake' as const, id: 'oracle:base' }
    const fake = fakeVercel({ runtime: 'local' })
    setVercelFetch(fake.fetch)
    process.env.VERCEL_TOKEN = fake.token
    process.env.VERCEL_TEAM_ID = fake.teamId
    process.env.VERCEL_PROJECT_ID = fake.projectId
    const root = mkdtempSync(join(tmpdir(), 'reeval-vercel-oracle-'))
    try {
      const oneToOne = await prepareVercel(vercel(), oracleAgent, {
        root,
        signal: AbortSignal.timeout(30_000),
        log: () => {},
        retry: (step) => step(),
      })
      assert.equal(oneToOne, null)

      const pooled = await prepareVercel(desc, oracleAgent, {
        root,
        signal: AbortSignal.timeout(30_000),
        log: () => {},
        retry: (step) => step(),
      })
      assert.ok(pooled && typeof pooled === 'object' && 'base' in pooled)
      assert.match((pooled as { base: { key: string } }).base.key, /:oracle$/)
    } finally {
      rmSync(root, { recursive: true, force: true })
      await fake.close()
    }
  })
})

describe('vercelDoctor', () => {
  test('fails when Node is below 22.19, passes when >= 22.19 with valid auth', async () => {
    const baseCtx = {
      root: process.cwd(),
      online: false,
      envFile: '.env.local',
      deps: {
        nodeVersion: '22.16.0',
        env: { VERCEL_TOKEN: 'vrc_secret', VERCEL_TEAM_ID: 'team_1' },
        vercelAccount: async () => {},
      },
    }
    const old = await vercelDoctor([vercel()], baseCtx as never)
    assert.equal(old.length, 1)
    assert.equal(old[0]?.status, 'fail')
    assert.match(old[0]?.summary ?? '', /22\.19/)

    const missingTeam = await vercelDoctor([vercel()], {
      ...baseCtx,
      deps: { ...baseCtx.deps, nodeVersion: '22.19.0', env: { VERCEL_TOKEN: 'vrc_secret' } },
    } as never)
    assert.equal(missingTeam[0]?.status, 'fail')
    assert.match(missingTeam[0]?.summary ?? '', /VERCEL_TEAM_ID/)

    const ok = await vercelDoctor([vercel()], {
      ...baseCtx,
      deps: { ...baseCtx.deps, nodeVersion: '22.19.0' },
    } as never)
    assert.equal(ok[0]?.status, 'ok')
    assert.match(ok[0]?.summary ?? '', /VERCEL_TOKEN/)

    const localOidc = await vercelDoctor([vercel()], {
      ...baseCtx,
      deps: { ...baseCtx.deps, nodeVersion: '22.19.0', env: {} },
    } as never)
    assert.equal(localOidc[0]?.status, 'ok')
    assert.match(localOidc[0]?.summary ?? '', /Vercel CLI \/ OIDC/)
  })
})
