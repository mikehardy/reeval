// Mellifera bastion SSH user equals the grant id: it must stay visible in history so attempts
// bind to mellifera-cli releases. The API key is still registered as a secret.
import assert from 'node:assert/strict'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, test } from 'node:test'
import { redactSecrets, registerSecret } from '../src/redact.ts'
import { type MelliferaMachine, openMelliferaPool } from '../src/sandbox/mellifera.ts'
import { newKey } from '../src/sandbox/ssh-pool.ts'
import type { MelliferaSandboxDescriptor } from '../src/types.ts'

const GRANT = 'a1b2c3d4e5f67890'
const API_KEY = 'mellifera-unit-api-key-not-a-grant'
const WAIT = 'wait-grant-id'

async function bodyOf(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(chunk as Buffer)
  const text = Buffer.concat(chunks).toString('utf8')
  return text ? JSON.parse(text) : undefined
}

describe('mellifera grant ids in recorded history', () => {
  let dir = ''
  let server: Server
  let baseUrl = ''
  let knownHosts = ''
  let requesterKey = ''
  let saved: { key?: string; url?: string } = {}

  before(async () => {
    dir = await mkdtemp(join(tmpdir(), 'reeval-mellifera-grant-id-'))
    const key = await newKey(dir, 'mellifera-grant-id')
    requesterKey = key.file
    knownHosts = join(dir, 'known_hosts')
    await writeFile(knownHosts, '')
    baseUrl = await new Promise<string>((resolve) => {
      server = createServer(async (req, res) => {
        const path = (req.url ?? '').split('?')[0] ?? ''
        const method = req.method ?? 'GET'
        const auth = req.headers.authorization ?? ''
        if (auth !== `Bearer ${API_KEY}`) {
          res.writeHead(403).end()
          return
        }
        if (method === 'POST' && path === '/v1/pool/waits') {
          await bodyOf(req)
          res.writeHead(201, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ waitId: WAIT }))
          return
        }
        if (method === 'POST' && path === `/v1/pool/waits/${WAIT}/check-in`) {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ state: 'granted', grantId: GRANT }))
          return
        }
        if (method === 'POST' && path === `/v1/pool/waits/${WAIT}/claim`) {
          await bodyOf(req)
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(
            JSON.stringify({
              grantId: GRANT,
              // Production bastion: SSH user is the grant id.
              connectUrl: `ssh://${GRANT}@127.0.0.1:2222`,
              holderTtlMs: 60_000,
              placement: 'host',
            }),
          )
          return
        }
        if (method === 'DELETE' && path === `/v1/pool/waits/${WAIT}`) {
          res.writeHead(200).end()
          return
        }
        if (method === 'POST' && path === `/v1/pool/grants/${GRANT}/release`) {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ ok: true }))
          return
        }
        res.writeHead(404).end()
      })
      server.listen(0, '127.0.0.1', () => {
        const port = (server.address() as AddressInfo).port
        resolve(`http://127.0.0.1:${port}`)
      })
    })
    saved = { key: process.env.MELLIFERA_API_KEY, url: process.env.MELLIFERA_BASE_URL }
    process.env.MELLIFERA_API_KEY = API_KEY
    process.env.MELLIFERA_BASE_URL = baseUrl
  })

  after(async () => {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()))
    })
    if (saved.key === undefined) delete process.env.MELLIFERA_API_KEY
    else process.env.MELLIFERA_API_KEY = saved.key
    if (saved.url === undefined) delete process.env.MELLIFERA_BASE_URL
    else process.env.MELLIFERA_BASE_URL = saved.url
  })

  test('pool start keeps the grant id as machine id and does not mark the SSH user secret', async () => {
    const sandbox: MelliferaSandboxDescriptor = {
      kind: 'mellifera',
      size: 'linux-self-hosted',
      apiKey: { kind: 'secret', from: 'MELLIFERA_API_KEY' },
      baseUrl: { kind: 'secret', from: 'MELLIFERA_BASE_URL' },
      knownHosts: { kind: 'file', path: knownHosts },
      requesterKey: { kind: 'file', path: requesterKey },
      attemptsPerMachine: 1,
    }
    const { provider } = await openMelliferaPool(sandbox, { runId: 'grant-id-unit', root: dir })
    const started = await provider.start(new AbortController().signal, 120)
    const info = started.info as MelliferaMachine
    assert.equal(info.id, GRANT)
    assert.equal(info.name, GRANT)
    assert.equal(info.user, GRANT)
    assert.equal(info.secretUser, undefined)
    assert.equal(
      redactSecrets(
        JSON.stringify({ resources: { machine: { id: info.id, name: info.name } } }),
        {},
      ),
      JSON.stringify({ resources: { machine: { id: GRANT, name: GRANT } } }),
    )
    assert.equal(redactSecrets(`bearer ${API_KEY}`, {}), 'bearer [REDACTED]')
    // ssh-pool only registers the user when secretUser is set (Daytona tokens).
    if (info.secretUser) registerSecret(info.user)
    assert.equal(redactSecrets(`grant ${GRANT}`, {}), `grant ${GRANT}`)
    await provider.remove(GRANT)
  })
})
