// The Mellifera pool client against a mocked core: reserve, claim, the renew
// heartbeat, and the grant routes. No network.
import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { describe, type TestContext, test } from 'node:test'
import {
  connect,
  extend,
  fromKey,
  type Renewed,
  type Reservation,
  release,
  reserve,
  usage,
} from '../src/sandbox/mellifera-sdk/index.ts'
import {
  DIAL_TIMEOUT_MS,
  HELD_REQUEST_MARGIN_MS,
  heldRequestTimeoutMs,
  type MelliferaRequestInit,
  pinnedFetch,
} from '../src/sandbox/mellifera-sdk/pinned-tls.ts'

const KEY = 'test-bearer'
const BASE = 'core'
const GRANT = 'grant-1'
const WAIT = 'wait-1'
const CONNECT = 'session-connect'
const EXPIRES = '2026-11-10T00:00:00.000Z'
const HOLDER_TTL_MS = 3_000

type Call = {
  method: string
  url: string
  path: string
  body?: unknown
  authorization: string | null
  melliferaTimeoutMs?: number
  hasSignal?: boolean
}

type EnqueueReply = { ok: true } | { status: number; error: string; message?: string }

type CoreOptions = {
  holderTtlMs?: number
  checkIns?: unknown[]
  /** How many claim calls answer 409 before one succeeds. */
  failClaims?: number
  /** Enqueue answers in order; after the list, every call succeeds. */
  enqueueReplies?: EnqueueReply[]
  releases?: unknown[]
}

function mockCore(options: CoreOptions = {}) {
  const calls: Call[] = []
  const holderTtlMs = options.holderTtlMs ?? HOLDER_TTL_MS
  const checkIns = options.checkIns ?? [{ state: 'granted', grantId: GRANT }]
  const failClaims = options.failClaims ?? 0
  const enqueueReplies = options.enqueueReplies ?? []
  const releases = options.releases ?? [
    {
      grantId: GRANT,
      holder: 'holder-a',
      reason: 'holder-release',
      effect: 'released',
      caller: { principal: 'holder-a' },
    },
  ]
  let checks = 0
  let claims = 0
  let enqueues = 0
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    const path = url.slice(BASE.length)
    const method = init?.method ?? 'GET'
    const headers = new Headers(init?.headers)
    const melliferaInit = init as MelliferaRequestInit | undefined
    const melliferaTimeoutMs = melliferaInit?.melliferaTimeoutMs
    let body: unknown
    if (typeof init?.body === 'string') body = JSON.parse(init.body) as unknown
    calls.push({
      method,
      url,
      path,
      body,
      authorization: headers.get('authorization'),
      ...(typeof melliferaTimeoutMs === 'number' ? { melliferaTimeoutMs } : {}),
      ...(melliferaInit?.signal ? { hasSignal: true } : {}),
    })
    if (method === 'POST' && path === '/v1/pool/waits') {
      const reply = enqueueReplies[enqueues]
      enqueues += 1
      if (reply && !('ok' in reply && reply.ok)) {
        return Response.json(
          {
            error: reply.error,
            ...(typeof reply.message === 'string' ? { message: reply.message } : {}),
          },
          { status: reply.status },
        )
      }
      return Response.json({ waitId: WAIT, estimate: { reason: 'placed' } }, { status: 201 })
    }
    if (method === 'POST' && path === `/v1/pool/waits/${WAIT}/check-in`) {
      const answer = checkIns[Math.min(checks, checkIns.length - 1)] ?? { state: 'waiting' }
      checks += 1
      return Response.json(answer)
    }
    if (method === 'POST' && path === `/v1/pool/waits/${WAIT}/claim`) {
      claims += 1
      if (claims <= failClaims) {
        return Response.json({ error: 'unavailable', state: 'waiting' }, { status: 409 })
      }
      return Response.json({
        grantId: GRANT,
        connectUrl: CONNECT,
        token: 'claim-token',
        expiresAt: EXPIRES,
        holderTtlMs,
        placement: 'host',
      })
    }
    if (method === 'DELETE' && path === `/v1/pool/waits/${WAIT}`) {
      return Response.json({ ok: true })
    }
    if (method === 'POST' && path === `/v1/pool/grants/${GRANT}/extend`) {
      return Response.json({
        grantId: GRANT,
        expiresAt: '2026-11-10T02:00:00.000Z',
        capped: false,
      })
    }
    if (method === 'POST' && path === `/v1/pool/grants/${GRANT}/renew`) {
      return Response.json({
        grantId: GRANT,
        renewedAt: '2026-11-10T00:01:00.000Z',
        renewBy: '2026-11-10T00:31:00.000Z',
        holderTtlMs,
        expiresAt: EXPIRES,
      })
    }
    if (method === 'POST' && path === `/v1/pool/grants/${GRANT}/release`) {
      return Response.json({ ok: true })
    }
    if (method === 'GET' && path === '/v1/status/releases') {
      return Response.json({ releases })
    }
    return Response.json({ error: 'not-found' }, { status: 404 })
  }
  return { calls, fetch: fetchImpl }
}

function assertAuth(calls: Call[]): void {
  assert.ok(calls.length > 0)
  for (const call of calls) {
    assert.equal(call.authorization, `Bearer ${KEY}`)
    assert.equal(call.url, `${BASE}${call.path}`)
    assert.equal(call.url.includes(KEY), false)
    assert.equal(JSON.stringify(call.body ?? '').includes(KEY), false)
  }
}

function countRenews(calls: Call[]): number {
  return calls.filter((call) => call.method === 'POST' && call.path.endsWith('/renew')).length
}

async function flush(): Promise<void> {
  for (let i = 0; i < 20; i += 1) await Promise.resolve()
}

/** Advances fake timers until `ready`, flushing the promises each pause wakes. */
async function tickUntil(t: TestContext, ready: () => boolean, attempts = 30): Promise<void> {
  for (let i = 0; i < attempts; i += 1) {
    await flush()
    if (ready()) return
    t.mock.timers.tick(200)
  }
  throw new Error('the core did not advance')
}

function boot(t: TestContext, options?: CoreOptions) {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'] })
  const core = mockCore(options)
  const renewed: Renewed[] = []
  const client = fromKey(KEY, {
    baseUrl: BASE,
    fetch: core.fetch,
    onRenew: (event) => renewed.push(event),
  })
  let stop = () => {}
  t.after(() => stop())
  return {
    ...core,
    renewed,
    client,
    hold(reservation: Reservation) {
      const previous = stop
      stop = () => {
        reservation.stop()
        previous()
      }
    },
  }
}

const reserveInput = {
  kinds: ['linux-self-hosted'],
  ttlMs: 60_000,
  requesterKeyFingerprint: 'requester-fp',
}

describe('mellifera pool client', () => {
  test('enqueue retries 429 limit-exceeded then admits; other 429s fail', async (t) => {
    const refused = mockCore({
      enqueueReplies: [{ status: 429, error: 'rate-limited', message: 'slow down' }],
    })
    await assert.rejects(
      reserve(fromKey(KEY, { baseUrl: BASE, fetch: refused.fetch }), reserveInput),
      {
        message: '429 rate-limited: slow down',
      },
    )
    assert.equal(
      refused.calls.filter((call) => call.method === 'POST' && call.path === '/v1/pool/waits')
        .length,
      1,
    )

    const harness = boot(t, {
      enqueueReplies: [
        { status: 429, error: 'limit-exceeded', message: 'limit-exceeded' },
        { ok: true },
      ],
    })
    const pending = reserve(harness.client, reserveInput)
    // First step is 2 s jittered to [1 s, 2 s]; tick until the second enqueue lands.
    await tickUntil(
      t,
      () => harness.calls.filter((call) => call.path === '/v1/pool/waits').length >= 2,
      20,
    )
    const reservation = await pending
    harness.hold(reservation)
    assert.equal(
      harness.calls.filter((call) => call.method === 'POST' && call.path === '/v1/pool/waits')
        .length,
      2,
    )
    assert.equal(reservation.grantId, GRANT)
  })

  test('limit-exceeded without a message includes maxConcurrentGrants', async () => {
    // Core's grant-cap body: error code + numeric cap, no message field.
    const fetchImpl: typeof fetch = async () =>
      Response.json({ error: 'limit-exceeded', maxConcurrentGrants: 64 }, { status: 429 })
    await assert.rejects(
      extend(fromKey(KEY, { baseUrl: BASE, fetch: fetchImpl }), GRANT, { ttlMs: 1 }),
      (error: unknown) => {
        assert.ok(error instanceof Error)
        assert.equal(error.message, '429 limit-exceeded: limit-exceeded (maxConcurrentGrants=64)')
        assert.equal((error as { maxConcurrentGrants?: number }).maxConcurrentGrants, 64)
        return true
      },
    )
  })

  test('error with a message appends maxConcurrentGrants', async () => {
    const fetchImpl: typeof fetch = async () =>
      Response.json(
        {
          error: 'busy',
          message: 'pool is busy',
          maxConcurrentGrants: 32,
        },
        { status: 429 },
      )
    await assert.rejects(
      extend(fromKey(KEY, { baseUrl: BASE, fetch: fetchImpl }), GRANT, { ttlMs: 1 }),
      (error: unknown) => {
        assert.ok(error instanceof Error)
        assert.equal(error.message, '429 busy: pool is busy (maxConcurrentGrants=32)')
        assert.equal((error as { maxConcurrentGrants?: number }).maxConcurrentGrants, 32)
        return true
      },
    )
  })

  test('reserve claims a grant and omits waitMs unless a deadline is passed', async (t) => {
    const harness = boot(t)
    const reservation = await reserve(harness.client, reserveInput)
    harness.hold(reservation)
    assert.deepEqual(harness.calls[0]?.body, {
      kinds: ['linux-self-hosted'],
      ttlMs: 60_000,
      requesterKeyFingerprint: 'requester-fp',
    })
    assert.equal(Object.hasOwn(harness.calls[0]?.body ?? {}, 'waitMs'), false)
    assert.equal(Object.hasOwn(harness.calls[0]?.body ?? {}, 'requires'), false)
    assert.deepEqual(
      harness.calls.map((call) => `${call.method} ${call.path}`),
      [
        'POST /v1/pool/waits',
        `POST /v1/pool/waits/${WAIT}/check-in`,
        `POST /v1/pool/waits/${WAIT}/claim`,
      ],
    )
    // Held wait calls: no admission deadline → no socket timeout (CLI heldRequestTimeoutMs).
    assert.deepEqual(
      harness.calls.map((call) => call.melliferaTimeoutMs),
      [0, 0, 0],
    )
    assert.deepEqual(
      harness.calls.map((call) => call.hasSignal),
      [undefined, undefined, undefined],
    )
    assert.equal(harness.calls[2]?.body, undefined)
    assert.equal(reservation.grantId, GRANT)
    assert.equal(reservation.connectUrl, CONNECT)
    assert.equal(reservation.holderTtlMs, HOLDER_TTL_MS)
    assert.equal(reservation.expiresAt, EXPIRES)
    assert.equal(reservation.placement, 'host')
    assert.equal('token' in reservation, false)
    const beforeConnect = harness.calls.length
    assert.deepEqual(connect(harness.client, reservation.grantId), {
      grantId: GRANT,
      connectUrl: CONNECT,
    })
    assert.equal(harness.calls.length, beforeConnect)
    assertAuth(harness.calls)
  })

  test('reserve passes requires through on the wait body', async (t) => {
    const harness = boot(t)
    const reservation = await reserve(harness.client, {
      ...reserveInput,
      requires: { arch: 'arm64', size: 'M', xcode: ['16.2'] },
    })
    harness.hold(reservation)
    assert.deepEqual(harness.calls[0]?.body, {
      kinds: ['linux-self-hosted'],
      ttlMs: 60_000,
      requesterKeyFingerprint: 'requester-fp',
      requires: { arch: 'arm64', size: 'M', xcode: ['16.2'] },
    })
  })

  test('an explicit deadline is sent as waitMs', async (t) => {
    const harness = boot(t)
    const reservation = await reserve(harness.client, { ...reserveInput, waitMs: 600_000 })
    harness.hold(reservation)
    assert.deepEqual(harness.calls[0]?.body, {
      kinds: ['linux-self-hosted'],
      ttlMs: 60_000,
      requesterKeyFingerprint: 'requester-fp',
      waitMs: 600_000,
    })
    // Held socket timeout is remaining waitMs + HELD_REQUEST_MARGIN_MS (fake timers at t0).
    assert.deepEqual(
      harness.calls.map((call) => call.melliferaTimeoutMs),
      [
        600_000 + HELD_REQUEST_MARGIN_MS,
        600_000 + HELD_REQUEST_MARGIN_MS,
        600_000 + HELD_REQUEST_MARGIN_MS,
      ],
    )
  })

  test('release and renew omit the held socket timeout', async (t) => {
    const harness = boot(t)
    const reservation = await reserve(harness.client, reserveInput)
    harness.hold(reservation)
    await release(harness.client, reservation.grantId)
    const releaseCall = harness.calls.find((call) => call.path.endsWith('/release'))
    assert.ok(releaseCall)
    assert.equal(releaseCall.melliferaTimeoutMs, undefined)
  })

  test('reserve forwards the attempt signal on held wait calls', async (t) => {
    const harness = boot(t)
    const ac = new AbortController()
    const reservation = await reserve(harness.client, { ...reserveInput, signal: ac.signal })
    harness.hold(reservation)
    assert.deepEqual(
      harness.calls.map((call) => call.hasSignal),
      [true, true, true],
    )
  })

  test('reserve checks in until the grant is placed, then claims', async (t) => {
    const harness = boot(t, {
      checkIns: [
        { state: 'waiting', estimate: { reason: 'queued' } },
        { state: 'granted', grantId: GRANT },
      ],
    })
    const pending = reserve(harness.client, reserveInput)
    await tickUntil(t, () => harness.calls.some((call) => call.path.endsWith('/claim')))
    const reservation = await pending
    harness.hold(reservation)
    assert.deepEqual(
      harness.calls.map((call) => `${call.method} ${call.path}`),
      [
        'POST /v1/pool/waits',
        `POST /v1/pool/waits/${WAIT}/check-in`,
        `POST /v1/pool/waits/${WAIT}/check-in`,
        `POST /v1/pool/waits/${WAIT}/claim`,
      ],
    )
    assert.equal(Object.hasOwn(harness.calls[0]?.body ?? {}, 'waitMs'), false)
    assert.equal(reservation.grantId, GRANT)
  })

  test('without a deadline, queued check-ins continue past three minutes until granted', async (t) => {
    // 200ms pause × 1000 = 200s of waiting, past the old 180s budget, then granted.
    const checkIns: unknown[] = Array.from({ length: 1000 }, () => ({
      state: 'waiting',
      estimate: { reason: 'queued' },
    }))
    checkIns.push({ state: 'granted', grantId: GRANT })
    const harness = boot(t, { checkIns })
    const pending = reserve(harness.client, reserveInput)
    await tickUntil(t, () => harness.calls.some((call) => call.path.endsWith('/claim')), 1_200)
    const reservation = await pending
    harness.hold(reservation)
    assert.equal(reservation.grantId, GRANT)
    assert.equal(
      harness.calls.some(
        (call) => call.method === 'DELETE' && call.path === `/v1/pool/waits/${WAIT}`,
      ),
      false,
    )
  })

  test('a caller-supplied deadline stops checking in and cancels the wait', async (t) => {
    const harness = boot(t, {
      checkIns: [{ state: 'waiting', estimate: { reason: 'queued' } }],
    })
    const pending = reserve(harness.client, { ...reserveInput, waitMs: 1_000 })
    const rejection = pending.then(
      () => 'resolved',
      (error: unknown) => (error as Error).message,
    )
    for (let i = 0; i < 40; i += 1) {
      await flush()
      t.mock.timers.tick(200)
    }
    assert.match(await rejection, /timed out/)
    assert.ok(
      harness.calls.some(
        (call) => call.method === 'DELETE' && call.path === `/v1/pool/waits/${WAIT}`,
      ),
    )
  })

  test('reserve retries a claim that is not committed yet', async (t) => {
    const harness = boot(t, { failClaims: 1, holderTtlMs: 30_000 })
    const pending = reserve(harness.client, reserveInput)
    await tickUntil(
      t,
      () => harness.calls.filter((call) => call.path.endsWith('/claim')).length >= 2,
    )
    const reservation = await pending
    harness.hold(reservation)
    assert.deepEqual(
      harness.calls.map((call) => `${call.method} ${call.path}`),
      [
        'POST /v1/pool/waits',
        `POST /v1/pool/waits/${WAIT}/check-in`,
        `POST /v1/pool/waits/${WAIT}/claim`,
        `POST /v1/pool/waits/${WAIT}/check-in`,
        `POST /v1/pool/waits/${WAIT}/claim`,
      ],
    )
    assert.equal(reservation.connectUrl, CONNECT)
  })

  test('a claim that stays 409 past five seconds still succeeds once it commits', async (t) => {
    // 200ms pause × 30 claim misses ≈ 6s, past the old 25-attempt budget.
    const harness = boot(t, {
      failClaims: 30,
      holderTtlMs: 30_000,
      checkIns: Array.from({ length: 31 }, () => ({ state: 'granted', grantId: GRANT })),
    })
    const pending = reserve(harness.client, reserveInput)
    await tickUntil(
      t,
      () => harness.calls.filter((call) => call.path.endsWith('/claim')).length >= 31,
      80,
    )
    const reservation = await pending
    harness.hold(reservation)
    assert.equal(reservation.grantId, GRANT)
    assert.equal(harness.calls.filter((call) => call.path.endsWith('/claim')).length, 31)
    assert.equal(
      harness.calls.some(
        (call) => call.method === 'DELETE' && call.path === `/v1/pool/waits/${WAIT}`,
      ),
      false,
    )
  })

  test('a failed wait during claim retries cancels and throws', async (t) => {
    const harness = boot(t, {
      failClaims: 100,
      holderTtlMs: 30_000,
      checkIns: [
        { state: 'granted', grantId: GRANT },
        { state: 'failed', error: 'unavailable', message: 'grant commit failed' },
      ],
    })
    const pending = reserve(harness.client, reserveInput)
    const rejection = pending.then(
      () => 'resolved',
      (error: unknown) => (error as Error).message,
    )
    await tickUntil(
      t,
      () =>
        harness.calls.some(
          (call) => call.method === 'DELETE' && call.path === `/v1/pool/waits/${WAIT}`,
        ),
      40,
    )
    assert.equal(await rejection, 'grant commit failed')
    assert.ok(harness.calls.filter((call) => call.path.endsWith('/claim')).length >= 1)
  })

  test('a failed check-in cancels the wait and does not claim', async (t) => {
    const harness = boot(t, {
      checkIns: [{ state: 'failed', error: 'unavailable', message: 'no supply' }],
    })
    await assert.rejects(reserve(harness.client, reserveInput), { message: 'no supply' })
    assert.equal(
      harness.calls.some((call) => call.path.endsWith('/claim')),
      false,
    )
    assert.ok(
      harness.calls.some(
        (call) => call.method === 'DELETE' && call.path === `/v1/pool/waits/${WAIT}`,
      ),
    )
    assertAuth(harness.calls)
  })

  test('extend, usage, and release call the grant routes and release stops renew', async (t) => {
    const harness = boot(t)
    const reservation = await reserve(harness.client, reserveInput)
    harness.hold(reservation)
    const extended = await extend(harness.client, reservation.grantId, { ttlMs: 120_000 })
    assert.deepEqual(extended, {
      grantId: GRANT,
      expiresAt: '2026-11-10T02:00:00.000Z',
      capped: false,
    })
    const extendCall = harness.calls.find((call) => call.path.endsWith('/extend'))
    assert.deepEqual(extendCall?.body, { ttlMs: 120_000 })
    const seen = await usage(harness.client)
    assert.deepEqual(seen.releases, [
      {
        grantId: GRANT,
        holder: 'holder-a',
        reason: 'holder-release',
        effect: 'released',
        caller: { principal: 'holder-a' },
      },
    ])
    assert.equal(
      harness.calls.some((call) => call.method === 'GET' && call.path === '/v1/status/releases'),
      true,
    )
    const released = await release(harness.client, reservation.grantId)
    assert.deepEqual(released, { ok: true })
    t.mock.timers.tick(HOLDER_TTL_MS)
    await flush()
    assert.equal(countRenews(harness.calls), 0)
    assertAuth(harness.calls)
  })

  test('renews every holderTtlMs / 3 and a stopped heartbeat does not renew again', async (t) => {
    const harness = boot(t)
    const reservation = await reserve(harness.client, reserveInput)
    harness.hold(reservation)
    // 3000 / 3 is 1000: nothing is due at 999, and the first renew lands on 1000.
    t.mock.timers.tick(999)
    assert.equal(countRenews(harness.calls), 0)
    t.mock.timers.tick(1)
    assert.equal(countRenews(harness.calls), 1)
    await flush()
    t.mock.timers.tick(1000)
    assert.equal(countRenews(harness.calls), 2)
    await flush()
    assert.deepEqual(harness.renewed, [
      {
        grantId: GRANT,
        renewedAt: '2026-11-10T00:01:00.000Z',
        renewBy: '2026-11-10T00:31:00.000Z',
        holderTtlMs: HOLDER_TTL_MS,
        expiresAt: EXPIRES,
      },
      {
        grantId: GRANT,
        renewedAt: '2026-11-10T00:01:00.000Z',
        renewBy: '2026-11-10T00:31:00.000Z',
        holderTtlMs: HOLDER_TTL_MS,
        expiresAt: EXPIRES,
      },
    ])
    const renewCalls = harness.calls.filter((call) => call.path.endsWith('/renew'))
    assert.deepEqual(
      renewCalls.map((call) => call.body),
      [undefined, undefined],
    )
    reservation.stop()
    t.mock.timers.tick(HOLDER_TTL_MS * 3)
    await flush()
    assert.equal(countRenews(harness.calls), 2)
    assert.equal(harness.renewed.length, 2)
  })
})

describe('pinned Mellifera fetch timeouts', () => {
  test('heldRequestTimeoutMs matches the CLI bound', () => {
    assert.equal(DIAL_TIMEOUT_MS, 15_000)
    assert.equal(HELD_REQUEST_MARGIN_MS, 120_000)
    assert.equal(heldRequestTimeoutMs(undefined), 0)
    assert.equal(heldRequestTimeoutMs(900_000), 900_000 + HELD_REQUEST_MARGIN_MS)
  })

  test('a held wait call outlives the dial timeout; a non-held call does not', async () => {
    // Short dial stands in for DIAL_TIMEOUT_MS so the test does not wait 15 s.
    const dialMs = 80
    const holdMs = 220
    let server: Server | undefined
    try {
      server = createServer((_req, res) => {
        setTimeout(() => {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end('{}')
        }, holdMs)
      })
      await new Promise<void>((resolve) => {
        server?.listen(0, '127.0.0.1', () => resolve())
      })
      const { port } = server.address() as AddressInfo
      const origin = `http://127.0.0.1:${port}`
      const fetchImpl = pinnedFetch('unused-for-http', undefined, { dialTimeoutMs: dialMs })

      await assert.rejects(
        () => fetchImpl(`${origin}/v1/status/releases`),
        (error: unknown) => {
          assert.ok(error instanceof Error)
          assert.match(error.message, /Mellifera request timed out/)
          return true
        },
      )

      const heldInit: MelliferaRequestInit = { method: 'POST', melliferaTimeoutMs: 0 }
      const held = await fetchImpl(`${origin}/v1/pool/waits`, heldInit)
      assert.equal(held.status, 200)
      assert.equal(await held.text(), '{}')
    } finally {
      await new Promise<void>((resolve, reject) => {
        if (!server) {
          resolve()
          return
        }
        server.close((error) => (error ? reject(error) : resolve()))
      })
    }
  })

  test('aborting a held call with no deadline rejects promptly and destroys the socket', async () => {
    let hits = 0
    let closedEarly = false
    let server: Server | undefined
    try {
      server = createServer((req, res) => {
        hits += 1
        const markClosedEarly = () => {
          if (!res.writableEnded) closedEarly = true
        }
        res.on('close', markClosedEarly)
        req.on('close', markClosedEarly)
        // Hold forever: only abort tears the socket down.
        req.resume()
      })
      await new Promise<void>((resolve) => {
        server?.listen(0, '127.0.0.1', () => resolve())
      })
      const { port } = server.address() as AddressInfo
      const fetchImpl = pinnedFetch('unused-for-http')
      const ac = new AbortController()
      const pending = fetchImpl(`http://127.0.0.1:${port}/v1/pool/waits`, {
        method: 'POST',
        melliferaTimeoutMs: 0,
        signal: ac.signal,
      })
      await new Promise<void>((resolve, reject) => {
        const started = Date.now()
        const tick = () => {
          if (hits >= 1) {
            resolve()
            return
          }
          if (Date.now() - started > 2_000) {
            reject(new Error('server never saw the held request'))
            return
          }
          setTimeout(tick, 5)
        }
        tick()
      })
      const abortedAt = Date.now()
      ac.abort()
      await assert.rejects(pending, (error: unknown) => {
        assert.ok(error instanceof Error)
        assert.equal(error.name, 'AbortError')
        return true
      })
      assert.ok(Date.now() - abortedAt < 500, 'abort should reject promptly')
      await new Promise<void>((resolve, reject) => {
        const started = Date.now()
        const tick = () => {
          if (closedEarly) {
            resolve()
            return
          }
          if (Date.now() - started > 1_000) {
            reject(new Error('server never saw the aborted socket close'))
            return
          }
          setTimeout(tick, 5)
        }
        tick()
      })
      assert.equal(closedEarly, true)
    } finally {
      await new Promise<void>((resolve, reject) => {
        if (!server) {
          resolve()
          return
        }
        server.close((error) => (error ? reject(error) : resolve()))
      })
    }
  })

  test('an already-aborted signal never opens a request', async () => {
    let hits = 0
    let server: Server | undefined
    try {
      server = createServer((_req, res) => {
        hits += 1
        res.end('{}')
      })
      await new Promise<void>((resolve) => {
        server?.listen(0, '127.0.0.1', () => resolve())
      })
      const { port } = server.address() as AddressInfo
      const fetchImpl = pinnedFetch('unused-for-http')
      const ac = new AbortController()
      ac.abort()
      await assert.rejects(
        () =>
          fetchImpl(`http://127.0.0.1:${port}/v1/pool/waits`, {
            method: 'POST',
            melliferaTimeoutMs: 0,
            signal: ac.signal,
          }),
        (error: unknown) => {
          assert.ok(error instanceof Error)
          assert.equal(error.name, 'AbortError')
          return true
        },
      )
      await new Promise((resolve) => setTimeout(resolve, 50))
      assert.equal(hits, 0)
    } finally {
      await new Promise<void>((resolve, reject) => {
        if (!server) {
          resolve()
          return
        }
        server.close((error) => (error ? reject(error) : resolve()))
      })
    }
  })
})
