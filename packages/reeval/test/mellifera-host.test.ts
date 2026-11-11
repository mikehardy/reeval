// Two-variable Mellifera DX: mlf1 envelope → origin/pins, cache known hosts, explicit env wins.
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, test } from 'node:test'
import { UsageError } from '../src/errors.ts'
import {
  ensureMelliferaKnownHosts,
  isMelliferaCachePath,
  melliferaCacheDir,
  resolveMelliferaHostFile,
  resolveMelliferaKeyMaterial,
} from '../src/sandbox/mellifera-host.ts'
import {
  computeKeyCheck,
  decodeKeyEnvelope,
  encodeKeyEnvelope,
  KeyEnvelopeError,
  looksLikeKeyEnvelope,
} from '../src/sandbox/mellifera-sdk/key-envelope.ts'
import {
  createMellifera,
  MELLIFERA_API_KEY,
  MELLIFERA_BASE_URL,
  MELLIFERA_KNOWN_HOSTS,
} from '../src/sandbox-mellifera.ts'

const SECRET = 'a'.repeat(64)
const FED = 'fed-two-var-test'

/** Build an mlf1 envelope from a raw payload object (bypasses encodeKeyEnvelope validation). */
function envelopeFromPayload(payload: Record<string, unknown>, secret = SECRET): string {
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
  return `mlf1.${encoded}.${secret}.${computeKeyCheck('mlf1', encoded, secret)}`
}

async function bodyOf(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(chunk as Buffer)
  const text = Buffer.concat(chunks).toString('utf8')
  return text ? JSON.parse(text) : undefined
}

describe('mellifera host two-var path', () => {
  let cacheRoot = ''
  let savedCache: string | undefined
  let saved: Record<string, string | undefined> = {}

  before(async () => {
    cacheRoot = await mkdtemp(join(tmpdir(), 'reeval-mellifera-host-'))
    savedCache = process.env.XDG_CACHE_HOME
    process.env.XDG_CACHE_HOME = cacheRoot
    saved = {
      key: process.env[MELLIFERA_API_KEY],
      url: process.env[MELLIFERA_BASE_URL],
      known: process.env[MELLIFERA_KNOWN_HOSTS],
      requester: process.env.MELLIFERA_REQUESTER_KEY,
    }
  })

  after(async () => {
    if (savedCache === undefined) delete process.env.XDG_CACHE_HOME
    else process.env.XDG_CACHE_HOME = savedCache
    for (const [envName, value] of [
      [MELLIFERA_API_KEY, saved.key],
      [MELLIFERA_BASE_URL, saved.url],
      [MELLIFERA_KNOWN_HOSTS, saved.known],
      ['MELLIFERA_REQUESTER_KEY', saved.requester],
    ] as const) {
      if (value === undefined) delete process.env[envName]
      else process.env[envName] = value
    }
    await rm(cacheRoot, { recursive: true, force: true })
  })

  test('an mlf1 envelope yields origin and pins without base URL or path vars', () => {
    const envelope = encodeKeyEnvelope({
      url: 'http://127.0.0.1:9',
      federationId: FED,
      pins: [],
      secret: SECRET,
    })
    assert.equal(looksLikeKeyEnvelope(envelope), true)
    const decoded = decodeKeyEnvelope(envelope)
    assert.equal(decoded.payload.u, 'http://127.0.0.1:9')
    assert.equal(decoded.payload.f, FED)
    assert.deepEqual(decoded.payload.p, [])
    assert.equal(decoded.secret, SECRET)

    delete process.env[MELLIFERA_BASE_URL]
    delete process.env[MELLIFERA_KNOWN_HOSTS]
    delete process.env.MELLIFERA_REQUESTER_KEY
    process.env[MELLIFERA_API_KEY] = envelope

    const material = resolveMelliferaKeyMaterial(envelope, undefined)
    assert.equal(material.baseUrl, 'http://127.0.0.1:9')
    assert.deepEqual(material.pins, [])
    assert.equal(material.cacheKey, FED)
    assert.equal(material.bearer, SECRET)
    assert.equal(material.envelope, true)

    const mellifera = createMellifera()
    const sandbox = mellifera({ size: 'linux-self-hosted' })
    assert.equal(sandbox.knownHosts.path, join(melliferaCacheDir(FED), 'bastion_known_hosts'))
    assert.equal(sandbox.requesterKey.path, join(melliferaCacheDir(FED), 'id_ed25519'))
    assert.equal(isMelliferaCachePath(sandbox.knownHosts.path), true)
  })

  test('explicit MELLIFERA_BASE_URL and known-hosts path win over the envelope', async () => {
    const envelope = encodeKeyEnvelope({
      url: 'http://127.0.0.1:9',
      federationId: FED,
      pins: [],
      secret: SECRET,
    })
    const dir = await mkdtemp(join(cacheRoot, 'explicit-'))
    const known = join(dir, 'known_hosts')
    await writeFile(known, 'explicit-host ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIexplicit\n')
    process.env[MELLIFERA_API_KEY] = envelope
    process.env[MELLIFERA_BASE_URL] = 'http://127.0.0.1:8'
    process.env[MELLIFERA_KNOWN_HOSTS] = known
    delete process.env.MELLIFERA_REQUESTER_KEY

    const material = resolveMelliferaKeyMaterial(envelope, process.env[MELLIFERA_BASE_URL])
    assert.equal(material.baseUrl, 'http://127.0.0.1:8')

    const file = resolveMelliferaHostFile({
      envName: MELLIFERA_KNOWN_HOSTS,
      cacheKey: FED,
      fileName: 'bastion_known_hosts',
      baseDir: dir,
    })
    assert.equal(file.path, known)
    assert.equal(isMelliferaCachePath(file.path), false)

    const mellifera = createMellifera()
    const sandbox = mellifera({ size: 'linux-self-hosted' })
    assert.equal(sandbox.knownHosts.path, known)
    assert.equal(sandbox.requesterKey.path, join(melliferaCacheDir(FED), 'id_ed25519'))
  })

  test('a federation id with .. or / is refused without echoing the key', () => {
    for (const f of ['../escape', 'a/b', '..']) {
      const raw = envelopeFromPayload({ v: 1, u: 'http://127.0.0.1:9', f, p: [] })
      assert.throws(
        () => decodeKeyEnvelope(raw),
        (error: unknown) => {
          assert.ok(error instanceof KeyEnvelopeError)
          assert.equal(error.code, 'key-payload-invalid')
          assert.match(error.message, /payload f \(federationId\)/)
          assert.doesNotMatch(error.message, /mlf1\./)
          assert.equal(error.message.includes(SECRET), false)
          return true
        },
      )
      assert.throws(
        () => resolveMelliferaKeyMaterial(raw, undefined),
        (error: unknown) => {
          assert.ok(error instanceof UsageError)
          assert.match(error.message, /mellifera\(\)|federationId|payload f/)
          assert.doesNotMatch(error.message, /mlf1\./)
          assert.equal(error.message.includes(SECRET), false)
          return true
        },
      )
    }
    assert.throws(() => melliferaCacheDir('..'), UsageError)
    assert.throws(() => melliferaCacheDir('../x'), UsageError)
  })

  test('a corrupted check segment is refused', () => {
    const good = encodeKeyEnvelope({
      url: 'http://127.0.0.1:9',
      federationId: FED,
      pins: [],
      secret: SECRET,
    })
    const parts = good.split('.')
    const check = parts[3] ?? ''
    parts[3] = check[0] === 'A' ? `B${check.slice(1)}` : `A${check.slice(1)}`
    const bad = parts.join('.')
    assert.throws(
      () => decodeKeyEnvelope(bad),
      (error: unknown) => {
        assert.ok(error instanceof KeyEnvelopeError)
        assert.equal(error.code, 'key-check-failed')
        assert.doesNotMatch(error.message, /mlf1\./)
        assert.equal(error.message.includes(SECRET), false)
        return true
      },
    )
  })

  test('GET /v1/trust sends the 64-hex secret as Bearer, not the envelope', async () => {
    let authorization: string | null = null
    let server: Server
    const baseUrl = await new Promise<string>((resolve) => {
      server = createServer(async (req, res) => {
        const path = (req.url ?? '').split('?')[0] ?? ''
        if (req.method === 'GET' && path === '/v1/trust') {
          authorization = req.headers.authorization ?? null
          await bodyOf(req)
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(
            JSON.stringify({
              federationId: FED,
              globalUrl: 'http://127.0.0.1',
              principal: { id: 'p', role: 'member' },
              ca: { pem: '', pins: [] },
              bastion: {
                knownHosts: 'trust-host ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAItrust\n',
              },
              generatedAt: new Date().toISOString(),
            }),
          )
          return
        }
        res.writeHead(404).end()
      })
      server.listen(0, '127.0.0.1', () => {
        const { port } = server.address() as AddressInfo
        resolve(`http://127.0.0.1:${port}`)
      })
    })
    try {
      const envelope = encodeKeyEnvelope({
        url: baseUrl,
        federationId: `${FED}-bearer`,
        pins: [],
        secret: SECRET,
      })
      const material = resolveMelliferaKeyMaterial(envelope, undefined)
      assert.equal(material.bearer, SECRET)
      assert.equal(material.bearer.includes('mlf1'), false)
      const dir = melliferaCacheDir(material.cacheKey)
      await mkdir(dir, { recursive: true })
      const knownPath = join(dir, 'bastion_known_hosts')
      await ensureMelliferaKnownHosts(
        knownPath,
        { bearer: material.bearer, baseUrl: material.baseUrl },
        globalThis.fetch,
      )
      assert.equal(authorization, `Bearer ${SECRET}`)
      assert.equal(authorization?.includes('mlf1'), false)
      assert.equal(
        await readFile(knownPath, 'utf8'),
        'trust-host ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAItrust\n',
      )
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      )
    }
  })

  test('a missing bastion in trust is a clear UsageError', async () => {
    let server: Server
    const baseUrl = await new Promise<string>((resolve) => {
      server = createServer(async (req, res) => {
        const path = (req.url ?? '').split('?')[0] ?? ''
        if (req.method === 'GET' && path === '/v1/trust') {
          await bodyOf(req)
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(
            JSON.stringify({
              federationId: FED,
              globalUrl: 'http://127.0.0.1',
              principal: { id: 'p', role: 'member' },
              ca: { pem: '', pins: [] },
              bastion: null,
              generatedAt: new Date().toISOString(),
            }),
          )
          return
        }
        res.writeHead(404).end()
      })
      server.listen(0, '127.0.0.1', () => {
        const { port } = server.address() as AddressInfo
        resolve(`http://127.0.0.1:${port}`)
      })
    })
    try {
      const dir = melliferaCacheDir(`${FED}-null-bastion`)
      await mkdir(dir, { recursive: true })
      const knownPath = join(dir, 'bastion_known_hosts')
      await assert.rejects(
        () => ensureMelliferaKnownHosts(knownPath, { bearer: SECRET, baseUrl }, globalThis.fetch),
        (error: unknown) => {
          assert.ok(error instanceof UsageError)
          assert.match(
            error.message,
            /bastion: null|MELLIFERA_TRUST_BASTION_KNOWN_HOSTS|MELLIFERA_KNOWN_HOSTS/,
          )
          return true
        },
      )
      await assert.rejects(() => readFile(knownPath, 'utf8'), { code: 'ENOENT' })
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      )
    }
  })
})
