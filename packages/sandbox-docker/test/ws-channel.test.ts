import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import http from 'node:http'
import net from 'node:net'
import { describe, it } from 'node:test'
import { WebSocket } from 'ws'
import {
  connectWsExec,
  type ExecProcess,
  type ExecTransport,
  startGateway,
  toWsUrl,
  WS_SECRET_ENV,
  WS_SECRET_HEADER,
  wsExecBridgeScript,
} from '../src/index.ts'

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as net.AddressInfo).port
      server.close(() => resolve(port))
    })
  })
}

function localTransport(): ExecTransport {
  return {
    spawn(command, options) {
      const [file = '', ...args] = command
      const child = spawn(file, args, {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...process.env, ...options?.env },
      })
      return child as unknown as ExecProcess
    },
    async run(command, options) {
      const [file = '', ...args] = command
      return new Promise((resolve, reject) => {
        const child = spawn(file, args, { stdio: ['pipe', 'pipe', 'pipe'] })
        const out: Buffer[] = []
        const err: Buffer[] = []
        child.stdout.on('data', (chunk: Buffer) => out.push(chunk))
        child.stderr.on('data', (chunk: Buffer) => err.push(chunk))
        child.once('error', reject)
        child.once('close', (code) =>
          resolve({
            exitCode: code ?? 1,
            stdout: Buffer.concat(out),
            stderr: Buffer.concat(err),
          }),
        )
        if (options?.input) child.stdin.end(options.input)
        else child.stdin.end()
      })
    },
  }
}

async function httpViaProxy(
  proxyPort: number,
  targetUrl: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: proxyPort,
        method: 'GET',
        path: targetUrl,
        headers: {
          host: new URL(targetUrl).host,
          ...headers,
        },
      },
      (res) => {
        let body = ''
        res.setEncoding('utf8')
        res.on('data', (chunk) => {
          body += chunk
        })
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body }))
      },
    )
    req.once('error', reject)
    req.end()
  })
}

describe('ws-channel gateway transport', () => {
  it('converts http(s) URLs to ws(s)', () => {
    assert.equal(toWsUrl('https://sbx-18081.vercel.run'), 'wss://sbx-18081.vercel.run')
    assert.equal(toWsUrl('http://127.0.0.1:18081'), 'ws://127.0.0.1:18081')
    assert.equal(toWsUrl('wss://example.com/ws'), 'wss://example.com/ws')
  })

  it('rejects unauthenticated or wrong-secret WS handshakes with 401 and brokers requests over authenticated WS', async () => {
    const proxyPort = await freePort()
    const tunnelPort = await freePort()
    const secret = randomBytes(32).toString('hex')
    const upstream = http.createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ auth: req.headers.authorization, path: req.url }))
    })
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', () => resolve()))
    const upstreamPort = (upstream.address() as net.AddressInfo).port

    const transport = localTransport()
    // Stub installCa by intercepting only the sh -c CA install command so we don't touch /usr/local/share/ca-certificates.
    const safeTransport: ExecTransport = {
      spawn: transport.spawn,
      async run(command, options) {
        if (command[0] === 'sh' && command[1] === '-c' && command[2]?.includes('ca-certificates')) {
          return { exitCode: 0, stdout: Buffer.from(''), stderr: Buffer.from('') }
        }
        return transport.run(command, options)
      },
    }

    const gw = await startGateway(safeTransport, {
      port: proxyPort,
      allowLoopback: true,
      policy: { mode: 'allow-all' },
      transformations: [
        {
          match: { host: '127.0.0.1', pathPrefix: '/api' },
          headers: { authorization: 'Bearer real-secret-value' },
        },
      ],
      wsTunnel: {
        url: `ws://127.0.0.1:${tunnelPort}`,
        tunnelPort,
        secret,
        reconnect: { baseMs: 25, maxMs: 100, pingIntervalMs: 200 },
      },
    })

    try {
      // Unauthenticated WS upgrade is rejected with 401.
      const unauthStatus = await new Promise<number>((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${tunnelPort}`)
        ws.once('unexpected-response', (_req, res) => {
          res.resume()
          resolve(res.statusCode ?? 0)
        })
        ws.once('open', () => {
          ws.close()
          reject(new Error('unauthenticated connection unexpectedly opened'))
        })
        ws.once('error', () => {})
      })
      assert.equal(unauthStatus, 401)

      // Wrong secret is rejected with 401.
      const wrongStatus = await new Promise<number>((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${tunnelPort}`, {
          headers: { [WS_SECRET_HEADER]: '0'.repeat(64) },
        })
        ws.once('unexpected-response', (_req, res) => {
          res.resume()
          resolve(res.statusCode ?? 0)
        })
        ws.once('open', () => {
          ws.close()
          reject(new Error('wrong-secret connection unexpectedly opened'))
        })
        ws.once('error', () => {})
      })
      assert.equal(wrongStatus, 401)

      // Authenticated gateway forwards proxy requests through the WS tunnel and records traffic.
      const res = await httpViaProxy(proxyPort, `http://127.0.0.1:${upstreamPort}/api/hello`, {
        authorization: 'Bearer placeholder',
      })
      assert.equal(res.status, 200)
      const parsed = JSON.parse(res.body) as { auth: string; path: string }
      assert.equal(parsed.path, '/api/hello')
      assert.ok(gw.traffic().contacted.some((e) => e.host === '127.0.0.1'))

      // portUrl tunnels host -> sandbox over the same WS mux.
      const sandboxServer = http.createServer((_req, res) => {
        res.writeHead(200)
        res.end('from-sandbox')
      })
      await new Promise<void>((resolve) => sandboxServer.listen(0, '127.0.0.1', () => resolve()))
      const sandboxPort = (sandboxServer.address() as net.AddressInfo).port
      try {
        const url = await gw.portUrl(sandboxPort, 'http')
        const tunneled = await fetch(url)
        assert.equal(await tunneled.text(), 'from-sandbox')
      } finally {
        await new Promise<void>((resolve) => sandboxServer.close(() => resolve()))
      }

      // Force a WS drop by opening a second authenticated client (which kicks the current WS on the server),
      // closing it, and confirming the gateway reconnects and continues brokering requests.
      await new Promise<void>((resolve, reject) => {
        const intruder = new WebSocket(`ws://127.0.0.1:${tunnelPort}`, {
          headers: { [WS_SECRET_HEADER]: secret },
        })
        intruder.once('open', () => intruder.close())
        intruder.once('close', () => setTimeout(resolve, 20))
        intruder.once('error', reject)
      })

      // Give the gateway reconnect backoff a moment, then make a proxied request (which also queues if mid-reconnect).
      const afterReconnect = await httpViaProxy(
        proxyPort,
        `http://127.0.0.1:${upstreamPort}/api/after-reconnect`,
        { authorization: 'Bearer placeholder' },
      )
      assert.equal(afterReconnect.status, 200)
      assert.equal(
        (JSON.parse(afterReconnect.body) as { path: string }).path,
        '/api/after-reconnect',
      )
    } finally {
      await gw.close()
      await new Promise<void>((resolve) => upstream.close(() => resolve()))
    }
  })

  it('multiplexes concurrent exec processes over a single authenticated wsExecBridgeScript port', async () => {
    const port = await freePort()
    const secret = randomBytes(32).toString('hex')
    const server = spawn('node', ['-e', wsExecBridgeScript(port)], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, [WS_SECRET_ENV]: secret },
    })
    try {
      // Wait for server to bind
      await new Promise((r) => setTimeout(r, 80))

      // Run two concurrent processes with piped stdin and check stdout/stderr/exitCode
      const runOne = (input: string) =>
        new Promise<{ code: number | null; out: string; err: string }>((resolve, reject) => {
          const proc = connectWsExec({
            url: `http://127.0.0.1:${port}`,
            secret,
            argv: ['sh', '-c', 'cat; echo "err:$MY_VAR" >&2'],
            env: { MY_VAR: 'secret-val' },
          })
          let out = ''
          let err = ''
          proc.stdout.on('data', (d) => {
            out += d.toString('utf8')
          })
          proc.stderr.on('data', (d) => {
            err += d.toString('utf8')
          })
          proc.once('error', reject)
          proc.once('close', (code) => resolve({ code, out, err }))
          proc.stdin.end(input)
        })

      const [a, b] = await Promise.all([runOne('hello-a'), runOne('hello-b')])
      assert.equal(a.code, 0)
      assert.equal(a.out, 'hello-a')
      assert.equal(a.err.trim(), 'err:secret-val')
      assert.equal(b.code, 0)
      assert.equal(b.out, 'hello-b')

      // All 256 byte values round-trip cleanly without UTF-8 corruption.
      const binary = Buffer.from(Array.from({ length: 256 }, (_, i) => i))
      const binOut = await new Promise<Buffer>((resolve, reject) => {
        const proc = connectWsExec({
          url: `http://127.0.0.1:${port}`,
          secret,
          argv: ['cat'],
        })
        const chunks: Buffer[] = []
        proc.stdout.on('data', (d: Buffer) => chunks.push(d))
        proc.once('error', reject)
        proc.once('close', (code) => {
          if (code !== 0) reject(new Error(`cat exited ${code}`))
          else resolve(Buffer.concat(chunks))
        })
        proc.stdin.end(binary)
      })
      assert.ok(binOut.equals(binary), 'binary bytes 0x00..0xff preserved over wsExecBridge')

      // Killing an exec closes its whole process group (grandchild sleeper dies too).
      const killer = connectWsExec({
        url: `http://127.0.0.1:${port}`,
        secret,
        argv: ['sh', '-c', 'sleep 60 & echo $!; wait'],
      })
      const childPid = await new Promise<number>((resolve, reject) => {
        let buf = ''
        killer.stdout.on('data', (d: Buffer) => {
          buf += d.toString('utf8')
          const line = buf.split('\n')[0]?.trim()
          if (line && /^\d+$/.test(line)) resolve(Number(line))
        })
        killer.once('error', reject)
      })
      const killerClosed = new Promise<number | null>((resolve) => killer.once('close', resolve))
      killer.kill()
      await killerClosed
      // Wait briefly for kernel reap of the killed process group member.
      let alive = true
      for (let i = 0; i < 20; i++) {
        try {
          process.kill(childPid, 0)
          await new Promise((r) => setTimeout(r, 25))
        } catch {
          alive = false
          break
        }
      }
      assert.equal(
        alive,
        false,
        `grandchild pid ${childPid} should be killed with its process group`,
      )
    } finally {
      server.kill('SIGKILL')
    }
  })

  it('connectWsExec handles kill() during CONNECTING without throwing', async () => {
    const port = await freePort()
    const proc = connectWsExec({
      url: `http://127.0.0.1:${port}`,
      secret: 'test-secret',
      argv: ['true'],
    })
    const closed = new Promise<number | null>((resolve) => proc.once('close', resolve))
    proc.kill()
    const code = await closed
    assert.equal(code, null)
  })
})
