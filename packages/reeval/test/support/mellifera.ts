// A fake Mellifera core for tests: the pool routes reeval's client calls and backs each grant with
// an SSH VM container, like Boat's fake does for sandboxes.
import { createHash, randomBytes } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  MELLIFERA_API_KEY,
  MELLIFERA_BASE_URL,
  MELLIFERA_KNOWN_HOSTS,
  MELLIFERA_REQUESTER_KEY,
} from '../../src/internal-mellifera.ts'
import { newKey } from '../../src/sandbox/ssh-pool.ts'
import { type SshVm, startSshVm } from './ssh-vm.ts'

type Grant = {
  id: string
  vm: SshVm
  holderTtlMs: number
}

export type FakeMellifera = {
  url: string
  key: string
  dir: string
  knownHosts: string
  requesterKey: string
  live(): string[]
  close(): Promise<void>
}

async function bodyOf(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(chunk as Buffer)
  const text = Buffer.concat(chunks).toString('utf8')
  return text ? (JSON.parse(text) as Record<string, unknown>) : {}
}

/** known_hosts line OpenSSH looks up for `host`:`port` when HostKeyAlias is unset. */
function knownHostsName(host: string, port: string | number): string {
  const p = String(port)
  return p === '22' ? host : `[${host}]:${p}`
}

export async function fakeMellifera(runSeed = ''): Promise<FakeMellifera> {
  const dir = join(tmpdir(), `reeval-fake-mellifera-${randomBytes(4).toString('hex')}`)
  await mkdir(dir, { recursive: true })
  const key = await newKey(dir, 'mellifera')
  const knownHosts = join(dir, 'known_hosts')
  await writeFile(knownHosts, '')
  const grants = new Map<string, Grant>()
  const holderTtlMs = 1_800_000
  let server: Server
  const url = await new Promise<string>((resolve) => {
    server = createServer(async (req, res) => {
      const path = (req.url ?? '').split('?')[0] ?? ''
      const method = req.method ?? 'GET'
      const auth = req.headers.authorization ?? ''
      if (!auth.endsWith('test-key')) {
        res.writeHead(403).end()
        return
      }
      if (method === 'POST' && path === '/v1/pool/waits') {
        res.writeHead(201, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ waitId: `wait-${randomBytes(4).toString('hex')}` }))
        return
      }
      const waitMatch = /^\/v1\/pool\/waits\/([^/]+)\/check-in$/.exec(path)
      if (method === 'POST' && waitMatch) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ state: 'granted' }))
        return
      }
      const claimMatch = /^\/v1\/pool\/waits\/([^/]+)\/claim$/.exec(path)
      if (method === 'POST' && claimMatch) {
        await bodyOf(req)
        const grantId = createHash('sha256')
          .update(`${runSeed}:${grants.size}:${randomBytes(4).toString('hex')}`)
          .digest('hex')
          .slice(0, 16)
        const vm = await startSshVm(grantId)
        await vm.authorize(key.pub)
        const [host, port = '22'] = vm.endpoint.split(':')
        await writeFile(knownHosts, `${knownHostsName(host, port)} ${vm.hostKey.trim()}\n`, {
          flag: 'a',
        })
        grants.set(grantId, { id: grantId, vm, holderTtlMs })
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            grantId,
            connectUrl: `ssh://${vm.user}@${host}:${port}`,
            holderTtlMs,
            placement: 'host',
          }),
        )
        return
      }
      const grantMatch = /^\/v1\/pool\/grants\/([^/]+)\/(extend|renew|release)$/.exec(path)
      if (method === 'POST' && grantMatch) {
        const grantId = decodeURIComponent(grantMatch[1] as string)
        const action = grantMatch[2]
        if (!grants.has(grantId) && action !== 'release') {
          res.writeHead(404).end()
          return
        }
        if (action === 'renew') {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(
            JSON.stringify({
              grantId,
              renewedAt: new Date().toISOString(),
              renewBy: new Date(Date.now() + holderTtlMs).toISOString(),
              holderTtlMs,
            }),
          )
          return
        }
        if (action === 'extend') {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ grantId, expiresAt: new Date().toISOString(), capped: false }))
          return
        }
        const gone = grants.get(grantId)
        grants.delete(grantId)
        if (gone) await gone.vm.remove().catch(() => {})
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true }))
        return
      }
      if (method === 'GET' && path === '/v1/status/releases') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ releases: [] }))
        return
      }
      if (method === 'DELETE' && path.startsWith('/v1/pool/waits/')) {
        res.writeHead(200).end()
        return
      }
      res.writeHead(404).end()
    })
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as AddressInfo).port
      resolve(`http://127.0.0.1:${port}`)
    })
  })
  return {
    url,
    key: 'test-key',
    dir,
    knownHosts,
    requesterKey: key.file,
    live: () => [...grants.keys()],
    close: async () => {
      await Promise.all([...grants.values()].map((g) => g.vm.remove()))
      grants.clear()
      await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())))
    },
  }
}

export function melliferaConformanceEnv(
  fake: FakeMellifera,
  saved: Record<string, string | undefined>,
) {
  return {
    setup: () => {
      process.env[MELLIFERA_API_KEY] = fake.key
      process.env[MELLIFERA_BASE_URL] = fake.url
      process.env[MELLIFERA_KNOWN_HOSTS] = fake.knownHosts
      process.env[MELLIFERA_REQUESTER_KEY] = fake.requesterKey
    },
    restore: () => {
      for (const [name, value] of [
        [MELLIFERA_API_KEY, saved.key],
        [MELLIFERA_BASE_URL, saved.url],
        [MELLIFERA_KNOWN_HOSTS, saved.knownHosts],
        [MELLIFERA_REQUESTER_KEY, saved.requesterKey],
      ] as const) {
        if (value === undefined) delete process.env[name]
        else process.env[name] = value
      }
    },
    saved: {
      key: process.env[MELLIFERA_API_KEY],
      url: process.env[MELLIFERA_BASE_URL],
      knownHosts: process.env[MELLIFERA_KNOWN_HOSTS],
      requesterKey: process.env[MELLIFERA_REQUESTER_KEY],
    },
  }
}
