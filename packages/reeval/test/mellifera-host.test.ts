// Two-variable Mellifera DX: mlf1 envelope → origin/pins, cache known hosts, explicit env wins.
import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { missingCredentials, resolveConfig } from '../src/config.ts'
import { UsageError } from '../src/errors.ts'
import {
  createMellifera,
  MELLIFERA_API_KEY,
  MELLIFERA_BASE_URL,
  MELLIFERA_KNOWN_HOSTS,
} from '../src/internal-mellifera.ts'
import { sandboxKind } from '../src/sandbox/kinds.ts'
import {
  ensureMelliferaKnownHosts,
  ensureMelliferaRequesterKey,
  isMelliferaCachePath,
  isMelliferaDeferredPath,
  MELLIFERA_DEFERRED_CACHE_KEY,
  materializeMelliferaHostFiles,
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
import { newKey } from '../src/sandbox/ssh-pool.ts'

const REQUESTER_KEY_WORKER = 'REEVAL_MELLIFERA_REQUESTER_KEY_WORKER'
const REQUESTER_KEY_WORKER_CACHE = 'REEVAL_MELLIFERA_REQUESTER_KEY_WORKER_CACHE'

/** Child entry for the concurrent ensureMelliferaRequesterKey test (forked without --test). */
if (process.env[REQUESTER_KEY_WORKER] && process.env[REQUESTER_KEY_WORKER_CACHE]) {
  process.env.XDG_CACHE_HOME = process.env[REQUESTER_KEY_WORKER_CACHE]
  const path = process.env[REQUESTER_KEY_WORKER]
  try {
    await ensureMelliferaRequesterKey(path)
    process.send?.({ ok: true as const })
  } catch (error) {
    process.send?.({
      ok: false as const,
      message: error instanceof Error ? error.message : String(error),
    })
    process.exitCode = 1
  }
}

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

if (!process.env[REQUESTER_KEY_WORKER])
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
      const sandbox = mellifera({ kind: 'linux-self-hosted' })
      assert.equal(sandbox.knownHosts.path, join(melliferaCacheDir(FED), 'bastion_known_hosts'))
      assert.equal(sandbox.requesterKey.path, join(melliferaCacheDir(FED), 'id_ed25519'))
      assert.equal(isMelliferaCachePath(sandbox.knownHosts.path), true)
      assert.equal(
        existsSync(melliferaCacheDir(FED)),
        false,
        'mellifera() does not mkdir the host cache',
      )
    })

    test('mellifera({ kind, requires }) maps kind to descriptor.size and keeps requires', () => {
      delete process.env[MELLIFERA_API_KEY]
      const mellifera = createMellifera()
      const sandbox = mellifera({
        kind: 'macos-self-hosted',
        requires: { arch: 'arm64', xcode: ['16.2'], size: 'L' },
      })
      assert.equal(sandbox.kind, 'mellifera')
      assert.equal(sandbox.size, 'macos-self-hosted')
      assert.deepEqual(sandbox.requires, { arch: 'arm64', xcode: ['16.2'], size: 'L' })
    })

    test('mellifera() without a key returns a deferred descriptor and lists the credential', () => {
      delete process.env[MELLIFERA_API_KEY]
      delete process.env[MELLIFERA_BASE_URL]
      delete process.env[MELLIFERA_KNOWN_HOSTS]
      delete process.env.MELLIFERA_REQUESTER_KEY

      const mellifera = createMellifera()
      const sandbox = mellifera({ kind: 'linux-self-hosted' })
      assert.equal(sandbox.kind, 'mellifera')
      assert.equal(sandbox.size, 'linux-self-hosted')
      assert.equal(sandbox.apiKey.from, MELLIFERA_API_KEY)
      assert.equal(
        sandbox.knownHosts.path,
        join(melliferaCacheDir(MELLIFERA_DEFERRED_CACHE_KEY), 'bastion_known_hosts'),
      )
      assert.equal(
        sandbox.requesterKey.path,
        join(melliferaCacheDir(MELLIFERA_DEFERRED_CACHE_KEY), 'id_ed25519'),
      )
      assert.equal(isMelliferaDeferredPath(sandbox.knownHosts.path), true)
      assert.equal(existsSync(melliferaCacheDir(MELLIFERA_DEFERRED_CACHE_KEY)), false)

      materializeMelliferaHostFiles(sandbox, FED)
      assert.equal(sandbox.knownHosts.path, join(melliferaCacheDir(FED), 'bastion_known_hosts'))
      assert.equal(sandbox.requesterKey.path, join(melliferaCacheDir(FED), 'id_ed25519'))
      assert.equal(isMelliferaDeferredPath(sandbox.knownHosts.path), false)

      const creds = sandboxKind(sandbox).credentials?.(sandbox) ?? []
      assert.deepEqual(
        creds.map((c) => c.names),
        [[MELLIFERA_API_KEY], [MELLIFERA_BASE_URL]],
      )
      assert.deepEqual(
        missingCredentials(
          resolveConfig({}, cacheRoot),
          {},
          {
            sandboxes: [sandbox],
            harnesses: [],
          },
        ),
        [`${MELLIFERA_API_KEY} (for mellifera())`, `${MELLIFERA_BASE_URL} (for mellifera())`],
      )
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
      const sandbox = mellifera({ kind: 'linux-self-hosted' })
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
            assert.match(error.message, /no bastion host keys/)
            assert.match(error.message, /MELLIFERA_KNOWN_HOSTS/)
            assert.doesNotMatch(error.message, /MELLIFERA_TRUST_BASTION_KNOWN_HOSTS|the global/)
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

if (!process.env[REQUESTER_KEY_WORKER])
  describe('mellifera requester key cache lock', () => {
    let cacheRoot = ''
    let savedCache: string | undefined

    before(async () => {
      cacheRoot = await mkdtemp(join(tmpdir(), 'reeval-mellifera-key-'))
      savedCache = process.env.XDG_CACHE_HOME
      process.env.XDG_CACHE_HOME = cacheRoot
    })

    after(async () => {
      if (savedCache === undefined) delete process.env.XDG_CACHE_HOME
      else process.env.XDG_CACHE_HOME = savedCache
      await rm(cacheRoot, { recursive: true, force: true })
    })

    test('reuses a matching cached pair', async () => {
      const dir = melliferaCacheDir('fed-key-reuse')
      await mkdir(dir, { recursive: true, mode: 0o700 })
      const made = await newKey(dir, 'mellifera')
      const beforePriv = await readFile(made.file)
      const beforePub = await readFile(`${made.file}.pub`)
      await ensureMelliferaRequesterKey(made.file)
      assert.deepEqual(await readFile(made.file), beforePriv)
      assert.deepEqual(await readFile(`${made.file}.pub`), beforePub)
    })

    test('mismatched halves are a UsageError and left unchanged', async () => {
      const dir = melliferaCacheDir('fed-key-mismatch')
      await mkdir(dir, { recursive: true, mode: 0o700 })
      const a = await newKey(dir, 'mellifera')
      const otherDir = await mkdtemp(join(cacheRoot, 'other-key-'))
      const b = await newKey(otherDir, 'mellifera')
      const pubPath = `${a.file}.pub`
      const wrongPub = await readFile(`${b.file}.pub`)
      await writeFile(pubPath, wrongPub)
      const beforePriv = await readFile(a.file)
      const beforePub = Buffer.from(wrongPub)
      await assert.rejects(
        () => ensureMelliferaRequesterKey(a.file),
        (error: unknown) => {
          assert.ok(error instanceof UsageError)
          assert.match(error.message, /do not match/)
          assert.equal(error.message.includes(a.file), true)
          assert.equal(error.message.includes(pubPath), true)
          return true
        },
      )
      assert.deepEqual(await readFile(a.file), beforePriv)
      assert.deepEqual(await readFile(pubPath), beforePub)
    })

    test('two processes create exactly one pair and both succeed', async () => {
      const dir = melliferaCacheDir('fed-key-concurrent')
      await mkdir(dir, { recursive: true, mode: 0o700 })
      const keyPath = join(dir, 'id_ed25519')
      assert.equal(existsSync(keyPath), false)

      const worker = (label: string) =>
        new Promise<{ ok: true } | { ok: false; message: string }>((resolve, reject) => {
          let settled = false
          const child = fork(fileURLToPath(import.meta.url), [], {
            execArgv: ['--experimental-strip-types', '--no-warnings'],
            env: {
              ...process.env,
              [REQUESTER_KEY_WORKER]: keyPath,
              [REQUESTER_KEY_WORKER_CACHE]: cacheRoot,
              XDG_CACHE_HOME: cacheRoot,
            },
            stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
          })
          child.on('message', (msg) => {
            if (settled) return
            settled = true
            resolve(msg as { ok: true } | { ok: false; message: string })
          })
          child.on('error', (error) => {
            if (settled) return
            settled = true
            reject(error)
          })
          child.on('exit', (code, signal) => {
            if (settled) return
            settled = true
            reject(
              new Error(
                `${label} exited ${code ?? 'null'}${signal ? ` signal ${signal}` : ''} without a result`,
              ),
            )
          })
        })

      const [a, b] = await Promise.all([worker('a'), worker('b')])
      assert.equal(a.ok, true, a.ok ? '' : a.message)
      assert.equal(b.ok, true, b.ok ? '' : b.message)
      assert.equal(existsSync(keyPath), true)
      assert.equal(existsSync(`${keyPath}.pub`), true)
      const priv = readFileSync(keyPath)
      const pub = readFileSync(`${keyPath}.pub`, 'utf8')
      await ensureMelliferaRequesterKey(keyPath)
      assert.deepEqual(readFileSync(keyPath), priv)
      assert.equal(readFileSync(`${keyPath}.pub`, 'utf8'), pub)
    })

    test('an explicit non-cache path is unchanged: missing throws, present returns', async () => {
      const dir = await mkdtemp(join(cacheRoot, 'explicit-key-'))
      const missing = join(dir, 'missing_id_ed25519')
      assert.equal(isMelliferaCachePath(missing), false)
      await assert.rejects(
        () => ensureMelliferaRequesterKey(missing),
        (error: unknown) => {
          assert.ok(error instanceof UsageError)
          assert.match(error.message, /does not exist on the host/)
          assert.equal(error.message.includes(missing), true)
          return true
        },
      )
      const made = await newKey(dir, 'mellifera')
      assert.equal(isMelliferaCachePath(made.file), false)
      const beforePriv = await readFile(made.file)
      const beforePub = await readFile(`${made.file}.pub`)
      await ensureMelliferaRequesterKey(made.file)
      assert.deepEqual(await readFile(made.file), beforePriv)
      assert.deepEqual(await readFile(`${made.file}.pub`), beforePub)
    })

    test('an empty lock older than the grace is broken and the key is created', async () => {
      const dir = melliferaCacheDir('fed-key-empty-lock')
      await mkdir(dir, { recursive: true, mode: 0o700 })
      const keyPath = join(dir, 'id_ed25519')
      const lockPath = `${keyPath}.lock`
      await writeFile(lockPath, '')
      const old = Date.now() / 1000 - 10
      await utimes(lockPath, old, old)
      await ensureMelliferaRequesterKey(keyPath, { graceMs: 50, waitMs: 5_000 })
      assert.equal(existsSync(keyPath), true)
      assert.equal(existsSync(`${keyPath}.pub`), true)
      assert.equal(existsSync(lockPath), false)
    })

    test('a lock naming another hostname with an old mtime is broken', async () => {
      const dir = melliferaCacheDir('fed-key-foreign-host')
      await mkdir(dir, { recursive: true, mode: 0o700 })
      const keyPath = join(dir, 'id_ed25519')
      const lockPath = `${keyPath}.lock`
      await writeFile(lockPath, `other-host.example\n${process.pid}\n`)
      const old = Date.now() / 1000 - 10
      await utimes(lockPath, old, old)
      await ensureMelliferaRequesterKey(keyPath, { graceMs: 50, waitMs: 200 })
      assert.equal(existsSync(keyPath), true)
      assert.equal(existsSync(`${keyPath}.pub`), true)
      assert.equal(existsSync(lockPath), false)
    })

    test('a fresh lock held by a live process times out naming the path', async () => {
      const dir = melliferaCacheDir('fed-key-live-lock')
      await mkdir(dir, { recursive: true, mode: 0o700 })
      const keyPath = join(dir, 'id_ed25519')
      const lockPath = `${keyPath}.lock`
      await writeFile(lockPath, `${hostname()}\n${process.pid}\n`)
      await assert.rejects(
        () => ensureMelliferaRequesterKey(keyPath, { graceMs: 50, waitMs: 150 }),
        (error: unknown) => {
          assert.ok(error instanceof UsageError)
          assert.equal(error.message.includes(lockPath), true)
          assert.match(error.message, /remove it/)
          return true
        },
      )
      assert.equal(existsSync(keyPath), false)
      assert.equal(existsSync(lockPath), true)
    })
  })
