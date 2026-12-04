// Mellifera error copy: stable codes and fetch causes in reeval voice, no operator internals.
import assert from 'node:assert/strict'
import { existsSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { probeMelliferaAccount } from '../src/sandbox/mellifera.ts'
import {
  fetchCauseCode,
  fetchCausePhrase,
  MELLIFERA_DEFAULT_SERVICE_MAX_CONCURRENT,
  melliferaCodeMessage,
  melliferaErrorMessage,
} from '../src/sandbox/mellifera-errors.ts'
import { MelliferaRequestError } from '../src/sandbox/mellifera-sdk/index.ts'
import { KeyEnvelopeError } from '../src/sandbox/mellifera-sdk/key-envelope.ts'
import { hostEnv, readSecretsFile } from '../src/secrets-file.ts'
import type { MelliferaSandboxDescriptor } from '../src/types.ts'
import { tempDir } from './helpers.ts'

const sandbox = (over: Partial<MelliferaSandboxDescriptor> = {}): MelliferaSandboxDescriptor => ({
  kind: 'mellifera',
  apiKey: { kind: 'secret', from: 'MELLIFERA_API_KEY' },
  baseUrl: { kind: 'secret', from: 'MELLIFERA_BASE_URL' },
  knownHosts: { kind: 'file', path: '/tmp/kh' },
  requesterKey: { kind: 'file', path: '/tmp/rk' },
  size: 'linux-self-hosted',
  ...over,
})

type WaitPost = {
  kinds?: string[]
  requires?: MelliferaSandboxDescriptor['requires']
  ttlMs?: number
  waitMs?: number
  requesterKeyFingerprint?: string
}

async function withFakeCore(
  handler: (req: {
    method: string
    path: string
    auth: string
    body: WaitPost | null
  }) => { status: number; body: unknown } | undefined,
  run: (baseUrl: string, hits: string[], posts: WaitPost[], deletes: string[]) => Promise<void>,
): Promise<void> {
  const hits: string[] = []
  const posts: WaitPost[] = []
  const deletes: string[] = []
  let server: Server
  const baseUrl = await new Promise<string>((resolve) => {
    server = createServer((req, res) => {
      const path = (req.url ?? '').split('?')[0] ?? ''
      hits.push(`${req.method} ${path}`)
      const auth = req.headers.authorization ?? ''
      const chunks: Buffer[] = []
      req.on('data', (c) => chunks.push(c as Buffer))
      req.on('end', () => {
        let body: WaitPost | null = null
        if (chunks.length) {
          try {
            body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as WaitPost
          } catch {
            body = null
          }
        }
        if (req.method === 'POST' && path === '/v1/pool/waits' && body) posts.push(body)
        if (req.method === 'DELETE' && path.startsWith('/v1/pool/waits/')) {
          deletes.push(path)
        }
        const answered = handler({ method: req.method ?? 'GET', path, auth, body })
        if (!answered) {
          res.writeHead(404).end()
          return
        }
        res.writeHead(answered.status, { 'content-type': 'application/json' })
        res.end(JSON.stringify(answered.body))
      })
    })
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo
      resolve(`http://127.0.0.1:${port}`)
    })
  })
  try {
    await run(baseUrl, hits, posts, deletes)
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve())),
    )
  }
}

const serviceTrust = {
  federationId: 'fed',
  principal: { id: 'svc', role: 'service' },
  bastion: { knownHosts: 'host ssh-ed25519 AAAA\n' },
  generatedAt: new Date().toISOString(),
}

describe('mellifera error copy', () => {
  test('maps stable codes without operator internals', () => {
    const codes = [
      'role-denied',
      'limit-exceeded',
      'requester-key-required',
      'bastion-unavailable',
      'repo-not-allowed',
    ] as const
    for (const code of codes) {
      const message = melliferaCodeMessage(code, {
        origin: 'https://core.example',
        maxConcurrentGrants: 32,
      })
      assert.doesNotMatch(message, /the global|TRUST_BASTION|MELLIFERA_TRUST/)
      assert.match(message, /Mellifera|mellifera|service|bastion|grant|requester|repository/i)
    }
    assert.match(
      melliferaCodeMessage('limit-exceeded'),
      new RegExp(String(MELLIFERA_DEFAULT_SERVICE_MAX_CONCURRENT)),
    )
    assert.match(melliferaCodeMessage('limit-exceeded', { maxConcurrentGrants: 8 }), /limit \(8\)/)
    assert.match(melliferaCodeMessage('role-denied'), /service key/)
    assert.match(
      melliferaCodeMessage('unavailable', {
        detail: 'the trust bundle needs a global coordinator',
      }),
      /global wait API|global core/,
    )
    assert.match(
      melliferaCodeMessage('unavailable', {
        detail: 'pool waits need a global coordinator',
      }),
      /global wait API|global core/,
    )
    assert.match(
      melliferaCodeMessage('trust-not-configured', { origin: 'https://core.example' }),
      /ask your Mellifera operator/,
    )
    assert.match(melliferaCodeMessage('trust-material-invalid'), /ask your Mellifera operator/)
  })

  test('surfaces fetch cause codes', () => {
    const enotfound = Object.assign(new Error('fetch failed'), {
      cause: Object.assign(new Error('getaddrinfo'), { code: 'ENOTFOUND' }),
    })
    assert.equal(fetchCauseCode(enotfound), 'ENOTFOUND')
    assert.match(fetchCausePhrase(enotfound) ?? '', /ENOTFOUND/)
    assert.match(
      melliferaErrorMessage(enotfound, { origin: 'https://core.example', doing: 'GET /v1/trust' }),
      /ENOTFOUND/,
    )
    assert.doesNotMatch(
      melliferaErrorMessage(enotfound, { origin: 'https://core.example' }),
      /the global/,
    )

    const refused = Object.assign(new Error('connect'), { code: 'ECONNREFUSED' })
    assert.match(melliferaErrorMessage(refused, { doing: 'reach Mellifera' }), /ECONNREFUSED/)
  })

  test('wraps MelliferaRequestError and KeyEnvelopeError', () => {
    const denied = new MelliferaRequestError(403, 'role-denied', 'forbidden')
    assert.match(melliferaErrorMessage(denied), /service key/)
    const envelope = new KeyEnvelopeError('key-malformed', 'key is malformed: bad segment count')
    assert.match(melliferaErrorMessage(envelope), /mellifera\(\).*malformed/)
  })
})

describe('probeMelliferaAccount', () => {
  test('missing key names MELLIFERA_API_KEY without crashing', async () => {
    const rows = await probeMelliferaAccount(sandbox(), false, {})
    assert.equal(rows[0]?.status, 'fail')
    assert.match(rows[0]?.summary ?? '', /MELLIFERA_API_KEY/)
  })

  test('offline does not claim the key works', async () => {
    const rows = await probeMelliferaAccount(sandbox(), false, {
      MELLIFERA_API_KEY: 'raw-bearer',
      MELLIFERA_BASE_URL: 'http://127.0.0.1:9',
    })
    assert.equal(rows[0]?.status, 'ok')
    assert.match(rows[0]?.summary ?? '', /--online asks Mellifera/)
    assert.doesNotMatch(rows[0]?.summary ?? '', /accepts|authenticated|role service/)
  })

  test('online probes trust + wait API without placing a grant', async () => {
    await withFakeCore(
      ({ method, path, auth, body }) => {
        if (!auth.includes('good-key')) {
          return { status: 401, body: { error: 'Authorization Bearer required' } }
        }
        if (method === 'GET' && path === '/v1/trust') {
          return { status: 200, body: serviceTrust }
        }
        if (method === 'POST' && path === '/v1/pool/waits') {
          // Core order: role → kinds → requires → ttlMs. Zero ttl never enqueues.
          if (body?.ttlMs === 0) {
            return {
              status: 400,
              body: { error: 'invalid-request', message: 'ttlMs must be a positive integer' },
            }
          }
          return {
            status: 201,
            body: { waitId: 'should-not-place', reason: 'placed', grantId: 'g1' },
          }
        }
        return undefined
      },
      async (baseUrl, hits, posts, deletes) => {
        const requires = { arch: 'arm64' as const, size: 'M' as const }
        const ok = await probeMelliferaAccount(sandbox({ requires }), true, {
          MELLIFERA_API_KEY: 'good-key',
          MELLIFERA_BASE_URL: baseUrl,
        })
        assert.equal(ok[0]?.status, 'ok')
        assert.match(ok[0]?.summary ?? '', /role service/)
        assert.match(
          ok[0]?.summary ?? '',
          new RegExp(
            `minted service default concurrent grant cap ${MELLIFERA_DEFAULT_SERVICE_MAX_CONCURRENT}`,
          ),
        )
        assert.match(ok[0]?.summary ?? '', /linux-self-hosted/)
        assert.ok(hits.includes('GET /v1/trust'))
        assert.ok(hits.includes('POST /v1/pool/waits'))
        assert.equal(posts.length, 1)
        assert.equal(posts[0]?.ttlMs, 0)
        assert.deepEqual(posts[0]?.requires, requires)
        assert.equal(Object.hasOwn(posts[0] ?? {}, 'waitMs'), false)
        assert.deepEqual(deletes, [], 'cancel path must not be the safety net')

        posts.length = 0
        const withoutRequires = await probeMelliferaAccount(sandbox(), true, {
          MELLIFERA_API_KEY: 'good-key',
          MELLIFERA_BASE_URL: baseUrl,
        })
        assert.equal(withoutRequires[0]?.status, 'ok')
        assert.equal(posts.length, 1)
        assert.equal(Object.hasOwn(posts[0] ?? {}, 'requires'), false)

        const bad = await probeMelliferaAccount(sandbox(), true, {
          MELLIFERA_API_KEY: 'bad-key',
          MELLIFERA_BASE_URL: baseUrl,
        })
        assert.equal(bad[0]?.status, 'fail')
        assert.doesNotMatch(bad[0]?.summary ?? '', /takes the key/)
      },
    )
  })

  test('online role-denied fails; limit-exceeded warns', async () => {
    let mode: 'role' | 'limit' = 'role'
    await withFakeCore(
      ({ method, path }) => {
        if (method === 'GET' && path === '/v1/trust') {
          if (mode === 'role') {
            return {
              status: 200,
              body: {
                principal: { id: 'desk', role: 'client' },
                bastion: { knownHosts: 'x' },
              },
            }
          }
          return {
            status: 200,
            body: {
              principal: { id: 'svc', role: 'service' },
              bastion: { knownHosts: 'x' },
            },
          }
        }
        if (method === 'POST' && path === '/v1/pool/waits') {
          return {
            status: 429,
            body: { error: 'limit-exceeded', maxConcurrentGrants: 4 },
          }
        }
        return undefined
      },
      async (baseUrl) => {
        const denied = await probeMelliferaAccount(sandbox(), true, {
          MELLIFERA_API_KEY: 'k',
          MELLIFERA_BASE_URL: baseUrl,
        })
        assert.equal(denied[0]?.status, 'fail')
        assert.match(denied[0]?.summary ?? '', /service key/)

        mode = 'limit'
        const limited = await probeMelliferaAccount(sandbox(), true, {
          MELLIFERA_API_KEY: 'k',
          MELLIFERA_BASE_URL: baseUrl,
        })
        assert.equal(limited[0]?.status, 'warn')
        assert.match(limited[0]?.summary ?? '', /limit \(4\)/)
      },
    )
  })

  test('non-global trust unavailable names the global wait API', async () => {
    await withFakeCore(
      ({ method, path }) => {
        if (method === 'GET' && path === '/v1/trust') {
          return {
            status: 503,
            body: {
              error: 'unavailable',
              message: 'pool waits need a global coordinator',
            },
          }
        }
        return undefined
      },
      async (baseUrl) => {
        const rows = await probeMelliferaAccount(sandbox(), true, {
          MELLIFERA_API_KEY: 'k',
          MELLIFERA_BASE_URL: baseUrl,
        })
        assert.equal(rows[0]?.status, 'fail')
        assert.match(rows[0]?.summary ?? '', /global wait API|global core/)
        assert.match(rows[0]?.fix ?? '', /global wait API|global core/)
      },
    )
  })

  test('a held-secret placeholder is not sent online; hostEnv restores the key', async () => {
    const realKey = 'held-mellifera-bearer-key'
    const file = join(tempDir('mellifera-held'), 'secrets.json')
    writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        secrets: { MELLIFERA_API_KEY: { mode: 'sandbox', value: realKey } },
      }),
    )
    process.env.REEVAL_SECRETS_FILE = file
    readSecretsFile()
    assert.equal(existsSync(file), false)
    assert.match(process.env.MELLIFERA_API_KEY ?? '', /^reeval_secret_/)
    assert.equal(hostEnv().MELLIFERA_API_KEY, realKey)

    const seenAuth: string[] = []
    await withFakeCore(
      ({ method, path, auth }) => {
        seenAuth.push(auth)
        if (!auth.includes(realKey)) {
          return { status: 401, body: { error: 'Authorization Bearer required' } }
        }
        if (method === 'GET' && path === '/v1/trust') {
          return { status: 200, body: serviceTrust }
        }
        if (method === 'POST' && path === '/v1/pool/waits') {
          return {
            status: 400,
            body: { error: 'invalid-request', message: 'ttlMs must be a positive integer' },
          }
        }
        return undefined
      },
      async (baseUrl) => {
        process.env.MELLIFERA_BASE_URL = baseUrl
        const withPlaceholder = await probeMelliferaAccount(sandbox(), true, process.env)
        assert.equal(withPlaceholder[0]?.status, 'fail')
        assert.ok(
          seenAuth.some((a) => a.includes('reeval_secret_') && !a.includes(realKey)),
          'raw process.env must not send the held value',
        )

        seenAuth.length = 0
        const withHost = await probeMelliferaAccount(sandbox(), true, hostEnv(process.env))
        assert.equal(withHost[0]?.status, 'ok')
        assert.ok(
          seenAuth.every((a) => a.includes(realKey) && !a.includes('reeval_secret_')),
          'hostEnv must send the held value, never the placeholder',
        )
      },
    )
    delete process.env.MELLIFERA_API_KEY
    delete process.env.MELLIFERA_BASE_URL
  })
})
