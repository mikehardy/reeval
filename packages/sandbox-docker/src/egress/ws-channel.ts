// Exposed-port WebSocket transport for the egress gateway: carries mux frames over a single
// authenticated WebSocket (256-bit per-trial secret header, RFC 6455) instead of process stdio,
// with exponential-backoff reconnection and ping keepalives. The in-VM server scripts are
// self-contained Node (no third-party packages inside the sandbox).
import { EventEmitter } from 'node:events'
import { type Duplex, PassThrough } from 'node:stream'
import WebSocket from 'ws'
import { createMux, link, type Mux } from './mux.ts'
import type { ExecProcess } from './transport.ts'

/** Upgrade header carrying the per-trial 256-bit tunnel secret. */
export const WS_SECRET_HEADER = 'x-reeval-tunnel-secret'
/** Environment variable that passes the secret to the in-VM root forwarder (never on argv). */
export const WS_SECRET_ENV = 'REEVAL_TUNNEL_SECRET'
/** Default exposed port inside the sandbox for the WebSocket gateway tunnel. */
export const WS_TUNNEL_PORT = 18081

export type WsReconnectOptions = {
  /** Initial reconnect delay in ms. Default 100. */
  baseMs?: number
  /** Maximum reconnect delay in ms. Default 5000. */
  maxMs?: number
  /** Reconnect attempts after an unexpected drop before stopping the gateway. Default 15. */
  maxAttempts?: number
  /** Keepalive ping interval in ms (0 disables). Default 25000. */
  pingIntervalMs?: number
}

export type WsTunnelOptions = {
  /** Exposed port inside the sandbox where the WS forwarder listens. */
  tunnelPort: number
  /** HTTP(S) or WS(S) URL reaching `tunnelPort` from the host. */
  url: string
  /** Per-trial 256-bit hex secret verified on upgrade via {@link WS_SECRET_HEADER}. */
  secret: string
  reconnect?: WsReconnectOptions
}

export const toWsUrl = (url: string): string =>
  url.replace(/^https:\/\//i, 'wss://').replace(/^http:\/\//i, 'ws://')

/**
 * Self-contained RFC 6455 WebSocket upgrade + binary frame server, serialized via `.toString()`
 * into the in-VM forwarder and stdio bridge scripts. Must stay completely self-contained.
 */
function createInlineWsServer(
  deps: {
    http: typeof import('node:http')
    crypto: typeof import('node:crypto')
  },
  secret: string,
  headerName: string,
  onClient: (client: {
    send(data: Buffer): void
    close(): void
    onMessage: ((data: Buffer) => void) | null
    onClose: (() => void) | null
  }) => void,
) {
  const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
  const expected = Buffer.from(secret, 'utf8')
  const authOk = (got: unknown): boolean => {
    if (typeof got !== 'string') return false
    const buf = Buffer.from(got, 'utf8')
    return buf.length === expected.length && deps.crypto.timingSafeEqual(buf, expected)
  }
  const encodeFrame = (opcode: number, payload: Buffer): Buffer => {
    const len = payload.length
    let header: Buffer
    if (len < 126) {
      header = Buffer.alloc(2)
      header[0] = 0x80 | opcode
      header[1] = len
    } else if (len < 65536) {
      header = Buffer.alloc(4)
      header[0] = 0x80 | opcode
      header[1] = 126
      header.writeUInt16BE(len, 2)
    } else {
      header = Buffer.alloc(10)
      header[0] = 0x80 | opcode
      header[1] = 127
      header.writeBigUInt64BE(BigInt(len), 2)
    }
    return Buffer.concat([header, payload])
  }
  const server = deps.http.createServer((_req, res) => {
    res.writeHead(401, { 'content-length': '0', connection: 'close' })
    res.end()
  })
  server.on('upgrade', (req, socket, head) => {
    const key = req.headers['sec-websocket-key']
    if (!authOk(req.headers[headerName]) || typeof key !== 'string' || !key) {
      socket.on('error', () => {})
      socket.end('HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\nConnection: close\r\n\r\n')
      const killer = setTimeout(() => {
        if (!socket.destroyed) socket.destroy()
      }, 1_000)
      killer.unref?.()
      socket.once('close', () => clearTimeout(killer))
      return
    }
    const accept = deps.crypto
      .createHash('sha1')
      .update(key + GUID)
      .digest('base64')
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    )
    let buf: Buffer = head.length ? Buffer.from(head) : Buffer.alloc(0)
    let closed = false
    let notified = false
    let fragChunks: Buffer[] | null = null
    const notifyClose = () => {
      if (notified) return
      notified = true
      client.onClose?.()
    }
    const client = {
      send(data: Buffer) {
        if (!closed && !socket.destroyed) socket.write(encodeFrame(0x2, data))
      },
      close() {
        if (!closed) {
          closed = true
          if (!socket.destroyed) {
            try {
              socket.end(encodeFrame(0x8, Buffer.alloc(0)))
            } catch {
              socket.destroy()
            }
            const killer = setTimeout(() => {
              if (!socket.destroyed) socket.destroy()
            }, 1_000)
            killer.unref?.()
            socket.once('close', () => clearTimeout(killer))
          }
        }
        notifyClose()
      },
      onMessage: null as ((data: Buffer) => void) | null,
      onClose: null as (() => void) | null,
    }
    const finish = () => {
      closed = true
      notifyClose()
    }
    const parse = () => {
      while (buf.length >= 2 && !closed) {
        const b0 = buf[0] as number
        const b1 = buf[1] as number
        const fin = (b0 & 0x80) !== 0
        const opcode = b0 & 0x0f
        const masked = (b1 & 0x80) !== 0
        let len = b1 & 0x7f
        let offset = 2
        if (len === 126) {
          if (buf.length < 4) return
          len = buf.readUInt16BE(2)
          offset = 4
        } else if (len === 127) {
          if (buf.length < 10) return
          len = Number(buf.readBigUInt64BE(2))
          offset = 10
        }
        const maskLen = masked ? 4 : 0
        if (buf.length < offset + maskLen + len) return
        const payload = Buffer.from(buf.subarray(offset + maskLen, offset + maskLen + len))
        if (masked) {
          const m0 = buf[offset] as number
          const m1 = buf[offset + 1] as number
          const m2 = buf[offset + 2] as number
          const m3 = buf[offset + 3] as number
          for (let i = 0; i < payload.length; i++) {
            const m = i % 4 === 0 ? m0 : i % 4 === 1 ? m1 : i % 4 === 2 ? m2 : m3
            payload[i] = (payload[i] as number) ^ m
          }
        }
        buf = buf.subarray(offset + maskLen + len)
        if (opcode === 0x8) {
          client.close()
          finish()
          return
        }
        if (opcode === 0x9) {
          if (!socket.destroyed) socket.write(encodeFrame(0xa, payload))
          continue
        }
        if (opcode === 0xa) continue
        if (opcode === 0x1 || opcode === 0x2) {
          if (fin) {
            client.onMessage?.(payload)
          } else {
            fragChunks = [payload]
          }
        } else if (opcode === 0x0 && fragChunks) {
          fragChunks.push(payload)
          if (fin) {
            const joined = Buffer.concat(fragChunks)
            fragChunks = null
            client.onMessage?.(joined)
          }
        }
      }
    }
    socket.on('data', (chunk: Buffer) => {
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk
      parse()
    })
    socket.on('end', () => {
      finish()
      if (!socket.destroyed) socket.end()
    })
    socket.on('error', finish)
    socket.on('close', finish)
    onClient(client)
    if (buf.length) parse()
  })
  return server
}

/**
 * In-VM WebSocket egress forwarder: listens on `127.0.0.1:proxyPort` for HTTP proxy connections
 * and `0.0.0.0:tunnelPort` for authenticated WebSocket connections from the host. Each reconnect
 * resets the mux cleanly so proxy traffic resumes without restarting the forwarder.
 * Must stay self-contained for `.toString()` injection.
 */
function wsForwarderMain(
  deps: {
    net: typeof import('node:net')
    http: typeof import('node:http')
    crypto: typeof import('node:crypto')
    Duplex: typeof Duplex
    secretEnv: string
    headerName: string
    error(message: string): void
    exit(code: number): void
  },
  makeMux: typeof createMux,
  linkStreams: typeof link,
  makeWsServer: typeof createInlineWsServer,
  proxyPort: number,
  tunnelPort: number,
): void {
  const secret = process.env[deps.secretEnv] ?? ''
  delete process.env[deps.secretEnv]
  if (!secret) {
    deps.error(`reeval ws forwarder: missing ${deps.secretEnv}`)
    deps.exit(1)
  }
  let activeMux: Mux | null = null
  let activeClient: { close(): void } | null = null
  let proxyListening = false
  const waiting: Array<{
    socket: import('node:net').Socket
    timer: ReturnType<typeof setTimeout>
    onError: () => void
  }> = []

  const removeWaiting = (socket: import('node:net').Socket) => {
    const idx = waiting.findIndex((w) => w.socket === socket)
    if (idx >= 0) {
      const [item] = waiting.splice(idx, 1)
      if (item) {
        clearTimeout(item.timer)
        socket.off('error', item.onError)
      }
    }
  }

  const attachProxySocket = (socket: import('node:net').Socket) => {
    if (activeMux) {
      linkStreams(socket, activeMux.open(proxyPort))
      return
    }
    const onError = () => {
      removeWaiting(socket)
      socket.destroy()
    }
    const timer = setTimeout(() => {
      removeWaiting(socket)
      socket.destroy()
    }, 10_000)
    timer.unref?.()
    waiting.push({ socket, timer, onError })
    socket.on('error', onError)
    socket.once('close', () => removeWaiting(socket))
  }

  const flushWaiting = () => {
    if (!activeMux) return
    while (waiting.length) {
      const next = waiting.shift()
      if (!next) break
      clearTimeout(next.timer)
      next.socket.off('error', next.onError)
      if (!next.socket.destroyed) linkStreams(next.socket, activeMux.open(proxyPort))
    }
  }

  const wsServer = makeWsServer(
    { http: deps.http, crypto: deps.crypto },
    secret,
    deps.headerName,
    (client) => {
      if (activeClient) activeClient.close()
      if (activeMux) activeMux.destroy()
      activeClient = client
      const mux = makeMux({
        Duplex: deps.Duplex,
        parity: 1,
        send: (frame) => client.send(frame),
        onOpen(stream, port) {
          const attempt = (hosts: string[]) => {
            const socket = deps.net.connect({ port, host: hosts[0], allowHalfOpen: true })
            const refused = (error: NodeJS.ErrnoException) => {
              if (error.code === 'ECONNREFUSED' && hosts.length > 1) attempt(hosts.slice(1))
              else stream.destroy()
            }
            socket.once('error', refused)
            socket.once('connect', () => {
              socket.off('error', refused)
              if (stream.destroyed) socket.destroy()
              else linkStreams(socket, stream)
            })
          }
          attempt(['127.0.0.1', '::1'])
        },
        onError(message) {
          deps.error(`reeval ws forwarder: ${message}`)
          client.close()
        },
      })
      activeMux = mux
      client.onMessage = (data) => mux.receive(data)
      client.onClose = () => {
        if (activeMux === mux) {
          activeMux = null
          activeClient = null
        }
        mux.destroy()
      }
      if (proxyListening) {
        mux.ready()
        flushWaiting()
      }
    },
  )

  const proxyServer = deps.net.createServer({ allowHalfOpen: true }, (socket) =>
    attachProxySocket(socket),
  )
  proxyServer.on('error', (error) => {
    deps.error(`reeval ws forwarder proxy: ${error.message}`)
    deps.exit(1)
  })
  wsServer.on('error', (error) => {
    deps.error(`reeval ws forwarder server: ${error.message}`)
    deps.exit(1)
  })
  proxyServer.listen(proxyPort, '127.0.0.1', () => {
    proxyListening = true
    if (activeMux) {
      activeMux.ready()
      flushWaiting()
    }
    wsServer.listen(tunnelPort, '0.0.0.0')
  })
}

/** The `node -e` script running {@link wsForwarderMain} inside the sandbox. */
export const wsForwarderScript = (proxyPort: number, tunnelPort: number): string =>
  `(${wsForwarderMain.toString()})({ net: require('node:net'), http: require('node:http'), crypto: require('node:crypto'), Duplex: require('node:stream').Duplex, secretEnv: ${JSON.stringify(WS_SECRET_ENV)}, headerName: ${JSON.stringify(WS_SECRET_HEADER)}, error: (m) => process.stderr.write(m + '\\n'), exit: (c) => process.exit(c) }, ${createMux.toString()}, ${link.toString()}, ${createInlineWsServer.toString()}, ${proxyPort}, ${tunnelPort})`

/**
 * In-VM WebSocket-to-exec bridge for pooled Docker-in-sandbox mode: listens on a single exposed
 * port (`0.0.0.0:tunnelPort`, protected by a per-VM 256-bit secret) and serves any number of
 * concurrent `ExecProcess` streams (for N trial containers and their egress gateways).
 * Wire tags:
 * - Client -> Server: 0x00 JSON `{ argv, env? }` (first frame), 0x01 stdin chunk, 0x02 stdin EOF.
 * - Server -> Client: 0x01 stdout chunk, 0x02 stderr chunk, 0x03 Int32BE exit code, 0x04 error text.
 * Must stay self-contained for `.toString()` injection.
 */
function wsExecBridgeMain(
  deps: {
    http: typeof import('node:http')
    crypto: typeof import('node:crypto')
    spawn: typeof import('node:child_process').spawn
    secretEnv: string
    headerName: string
    error(message: string): void
    exit(code: number): void
  },
  makeWsServer: typeof createInlineWsServer,
  tunnelPort: number,
): void {
  const secret = process.env[deps.secretEnv] ?? ''
  delete process.env[deps.secretEnv]
  if (!secret) {
    deps.error(`reeval ws exec bridge: missing ${deps.secretEnv}`)
    deps.exit(1)
  }
  const tagFrame = (tag: number, body: Buffer) => {
    const out = Buffer.allocUnsafe(1 + body.length)
    out[0] = tag
    body.copy(out, 1)
    return out
  }
  const wsServer = makeWsServer(
    { http: deps.http, crypto: deps.crypto },
    secret,
    deps.headerName,
    (client) => {
      let child: ReturnType<typeof deps.spawn> | null = null
      const killChild = () => {
        if (!child) return
        const c = child
        child = null
        if (typeof c.pid === 'number' && c.pid > 0) {
          try {
            process.kill(-c.pid, 'SIGKILL')
          } catch {}
        }
        try {
          c.kill('SIGKILL')
        } catch {}
      }
      client.onMessage = (data) => {
        if (!data.length) return
        const tag = data[0] as number
        const body = data.subarray(1)
        if (!child) {
          if (tag !== 0x00) {
            client.close()
            return
          }
          let spec: { argv?: string[]; env?: Record<string, string> }
          try {
            spec = JSON.parse(body.toString('utf8')) as {
              argv?: string[]
              env?: Record<string, string>
            }
          } catch {
            client.close()
            return
          }
          const [bin, ...args] = spec.argv ?? []
          if (!bin) {
            client.close()
            return
          }
          child = deps.spawn(bin, args, {
            detached: true,
            stdio: ['pipe', 'pipe', 'pipe'],
            env: spec.env ? { ...process.env, ...spec.env } : process.env,
          })
          child.stdin?.on('error', () => {})
          child.stdout?.on('data', (chunk: Buffer) => client.send(tagFrame(0x01, chunk)))
          child.stderr?.on('data', (chunk: Buffer) => client.send(tagFrame(0x02, chunk)))
          child.once('error', (err) => {
            client.send(tagFrame(0x04, Buffer.from(err.message, 'utf8')))
            client.close()
          })
          child.once('close', (code) => {
            const exitBuf = Buffer.allocUnsafe(4)
            exitBuf.writeInt32BE(code ?? 1, 0)
            client.send(tagFrame(0x03, exitBuf))
            child = null
            client.close()
          })
          return
        }
        if (tag === 0x01) {
          if (child.stdin && !child.stdin.destroyed) child.stdin.write(body)
        } else if (tag === 0x02) {
          if (child.stdin && !child.stdin.destroyed) child.stdin.end()
        }
      }
      client.onClose = () => killChild()
    },
  )
  wsServer.on('error', (error) => {
    deps.error(`reeval ws exec bridge: ${error.message}`)
    deps.exit(1)
  })
  wsServer.listen(tunnelPort, '0.0.0.0')
}

/** The `node -e` script running {@link wsExecBridgeMain} inside a pooled Docker VM. */
export const wsExecBridgeScript = (tunnelPort: number): string =>
  `(${wsExecBridgeMain.toString()})({ http: require('node:http'), crypto: require('node:crypto'), spawn: require('node:child_process').spawn, secretEnv: ${JSON.stringify(WS_SECRET_ENV)}, headerName: ${JSON.stringify(WS_SECRET_HEADER)}, error: (m) => process.stderr.write(m + '\\n'), exit: (c) => process.exit(c) }, ${createInlineWsServer.toString()}, ${tunnelPort})`

/**
 * Spawns one remote process over a running {@link wsExecBridgeScript} server, exposing it as a
 * standard {@link ExecProcess} for `RemoteEngine.transport.spawn`.
 */
export function connectWsExec(options: {
  url: string
  secret: string
  argv: readonly string[]
  env?: Record<string, string>
  pingIntervalMs?: number
  connectTimeoutMs?: number
}): ExecProcess {
  const emitter = new EventEmitter()
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const stderr = new PassThrough()
  const wsUrl = toWsUrl(options.url)
  const pingIntervalMs = options.pingIntervalMs ?? 25_000
  const connectDeadline = Date.now() + (options.connectTimeoutMs ?? 15_000)
  const pending: Buffer[] = []
  let stdinEnded = false
  let opened = false
  let finished = false
  let exitCode: number | null = null
  let activeWs: WebSocket | null = null
  let retryTimer: ReturnType<typeof setTimeout> | null = null
  let pingTimer: ReturnType<typeof setInterval> | null = null
  let attempt = 0

  const frame = (tag: number, body?: Buffer) => {
    const out = Buffer.allocUnsafe(1 + (body?.length ?? 0))
    out[0] = tag
    body?.copy(out, 1)
    return out
  }

  const clearTimers = () => {
    if (retryTimer) {
      clearTimeout(retryTimer)
      retryTimer = null
    }
    if (pingTimer) {
      clearInterval(pingTimer)
      pingTimer = null
    }
  }

  const finish = (code: number | null) => {
    if (finished) return
    finished = true
    clearTimers()
    stdout.end()
    stderr.end()
    stdin.destroy()
    emitter.emit('close', code)
  }

  const sendRaw = (buf: Buffer) => {
    if (finished) return
    if (!opened) {
      pending.push(buf)
      return
    }
    if (activeWs && activeWs.readyState === WebSocket.OPEN) activeWs.send(buf, { binary: true })
  }

  stdin.on('data', (chunk: Buffer) => sendRaw(frame(0x01, Buffer.from(chunk))))
  stdin.on('end', () => {
    stdinEnded = true
    if (opened && activeWs && activeWs.readyState === WebSocket.OPEN) {
      activeWs.send(frame(0x02), { binary: true })
    }
  })

  const retryConnect = (reason: Error) => {
    if (finished) return
    if (Date.now() >= connectDeadline) {
      emitter.emit('error', reason)
      finish(1)
      return
    }
    const delay = Math.min(500, 50 * 2 ** Math.min(attempt, 4))
    attempt++
    retryTimer = setTimeout(connect, delay)
    retryTimer.unref?.()
  }

  const connect = () => {
    if (finished) return
    const ws = new WebSocket(wsUrl, {
      headers: { [WS_SECRET_HEADER]: options.secret },
      handshakeTimeout: 10_000,
    })
    activeWs = ws
    let settled = false
    let awaitingPong = false

    const failOrRetry = (err: Error, retryable: boolean) => {
      if (settled || finished) return
      settled = true
      if (pingTimer) {
        clearInterval(pingTimer)
        pingTimer = null
      }
      if (activeWs === ws) activeWs = null
      if (!opened && retryable) {
        retryConnect(err)
        return
      }
      emitter.emit('error', err)
      finish(1)
    }

    ws.once('unexpected-response', (_req, res) => {
      const status = res.statusCode ?? 0
      res.resume()
      ws.terminate()
      const retryable = status === 502 || status === 503 || status === 504
      failOrRetry(new Error(`ws exec bridge rejected connection (HTTP ${status})`), retryable)
    })

    ws.once('open', () => {
      if (finished) {
        ws.terminate()
        return
      }
      opened = true
      const init = Buffer.from(
        JSON.stringify({ argv: [...options.argv], ...(options.env && { env: options.env }) }),
        'utf8',
      )
      ws.send(frame(0x00, init), { binary: true })
      for (const chunk of pending) ws.send(chunk, { binary: true })
      pending.length = 0
      if (stdinEnded) ws.send(frame(0x02), { binary: true })
      if (pingIntervalMs > 0) {
        ws.on('pong', () => {
          awaitingPong = false
        })
        pingTimer = setInterval(() => {
          if (ws.readyState !== WebSocket.OPEN) return
          if (awaitingPong) {
            ws.terminate()
            failOrRetry(new Error('ws exec bridge keepalive ping timed out'), false)
            return
          }
          awaitingPong = true
          try {
            ws.ping()
          } catch {}
        }, pingIntervalMs)
        pingTimer.unref?.()
      }
    })

    ws.on('message', (data) => {
      const buf = Buffer.isBuffer(data)
        ? data
        : Array.isArray(data)
          ? Buffer.concat(data)
          : Buffer.from(data as ArrayBuffer)
      if (!buf.length) return
      const tag = buf[0] as number
      const body = buf.subarray(1)
      if (tag === 0x01) stdout.write(body)
      else if (tag === 0x02) stderr.write(body)
      else if (tag === 0x03 && body.length >= 4) exitCode = body.readInt32BE(0)
      else if (tag === 0x04) emitter.emit('error', new Error(body.toString('utf8')))
    })

    ws.once('error', (err) => {
      failOrRetry(err, !opened)
    })

    ws.once('close', () => {
      if (settled || finished) return
      settled = true
      if (pingTimer) {
        clearInterval(pingTimer)
        pingTimer = null
      }
      if (!opened) {
        retryConnect(new Error('ws exec bridge closed before opening'))
        return
      }
      finish(exitCode ?? 1)
    })
  }

  connect()

  return {
    stdin,
    stdout,
    stderr,
    kill() {
      if (!finished) {
        const ws = activeWs
        activeWs = null
        clearTimers()
        if (ws) {
          try {
            ws.terminate()
          } catch {}
        }
        finish(null)
      }
    },
    once(event: 'close' | 'error', listener: (...args: unknown[]) => void) {
      emitter.once(event, listener)
    },
    unref() {},
  } as unknown as ExecProcess
}

export type WsMuxChannel = {
  /** The active mux (swapped transparently on reconnect). */
  mux(): Mux | null
  /** Resolves once the first authenticated WebSocket receives READY. */
  ready: Promise<void>
  /** Permanently closes the WebSocket and cancels any pending reconnect. */
  close(): void
}

/**
 * Host-side reconnecting WebSocket client carrying mux frames for one gateway. Retries initial
 * connection while the forwarder starts, sends periodic ping keepalives, and reconnects with
 * exponential backoff on transient drops while the sandbox stays alive.
 */
export function connectWsMux(options: {
  url: string
  secret: string
  Duplex: typeof Duplex
  onOpen: (stream: Duplex, port: number) => void
  onFatal: (reason: string) => void
  reconnect?: WsReconnectOptions
  signal?: AbortSignal
}): WsMuxChannel {
  const wsUrl = toWsUrl(options.url)
  const baseMs = options.reconnect?.baseMs ?? 100
  const maxMs = options.reconnect?.maxMs ?? 5_000
  const maxAttempts = options.reconnect?.maxAttempts ?? 15
  const pingIntervalMs = options.reconnect?.pingIntervalMs ?? 25_000

  let closed = false
  let everReady = false
  let activeWs: WebSocket | null = null
  let activeMux: Mux | null = null
  let retryTimer: ReturnType<typeof setTimeout> | null = null
  let pingTimer: ReturnType<typeof setInterval> | null = null
  let attempts = 0
  let lastError = 'connection closed'

  const ready = {} as { promise: Promise<void>; resolve(): void; reject(error: unknown): void }
  ready.promise = new Promise<void>((resolve, reject) => Object.assign(ready, { resolve, reject }))

  const clearTimers = () => {
    if (retryTimer) {
      clearTimeout(retryTimer)
      retryTimer = null
    }
    if (pingTimer) {
      clearInterval(pingTimer)
      pingTimer = null
    }
  }

  const scheduleReconnect = (reason: string) => {
    if (closed) return
    lastError = reason
    if (!everReady) {
      // Initial connect retries quickly while the forwarder binds and the edge route warms up.
      const delay = Math.min(500, baseMs * 2 ** Math.min(attempts, 4))
      attempts++
      retryTimer = setTimeout(connect, delay)
      retryTimer.unref?.()
      return
    }
    if (attempts >= maxAttempts) {
      closed = true
      clearTimers()
      options.onFatal(`the gateway WebSocket disconnected (${lastError})`)
      return
    }
    const delay = Math.min(maxMs, baseMs * 2 ** attempts)
    attempts++
    retryTimer = setTimeout(connect, delay)
    retryTimer.unref?.()
  }

  const connect = () => {
    if (closed) return
    if (options.signal?.aborted) return
    const ws = new WebSocket(wsUrl, {
      headers: { [WS_SECRET_HEADER]: options.secret },
      handshakeTimeout: 10_000,
    })
    activeWs = ws
    let settled = false
    let wsReady = false
    let mux: Mux | null = null

    const teardownSocket = (reason: string) => {
      if (settled) return
      settled = true
      if (pingTimer) {
        clearInterval(pingTimer)
        pingTimer = null
      }
      if (activeWs === ws) activeWs = null
      if (activeMux === mux) activeMux = null
      mux?.destroy()
      if (!closed) scheduleReconnect(reason)
    }

    ws.once('unexpected-response', (_req, res) => {
      const code = res.statusCode ?? 0
      res.resume()
      if (code === 401 || code === 403) {
        closed = true
        clearTimers()
        const msg = `the gateway WebSocket rejected authentication (HTTP ${code})`
        ready.reject(new Error(msg))
        if (everReady) options.onFatal(msg)
        ws.terminate()
        settled = true
        return
      }
      ws.terminate()
      teardownSocket(`HTTP ${code}`)
    })

    ws.once('open', () => {
      if (closed) {
        ws.close()
        return
      }
      mux = createMux({
        Duplex: options.Duplex,
        parity: 0,
        send: (frame) => {
          if (!closed && ws.readyState === WebSocket.OPEN) ws.send(frame, { binary: true })
        },
        onOpen: options.onOpen,
        onReady: () => {
          wsReady = true
          attempts = 0
          activeMux = mux
          if (!everReady) {
            everReady = true
            ready.resolve()
          }
        },
        onError: (message) => {
          if (!wsReady) return
          ws.close()
          teardownSocket(`protocol error: ${message}`)
        },
      })
      if (pingIntervalMs > 0) {
        let awaitingPong = false
        ws.on('pong', () => {
          awaitingPong = false
        })
        pingTimer = setInterval(() => {
          if (ws.readyState !== WebSocket.OPEN) return
          if (awaitingPong) {
            ws.terminate()
            teardownSocket('ping timeout')
            return
          }
          awaitingPong = true
          try {
            ws.ping()
          } catch {}
        }, pingIntervalMs)
        pingTimer.unref?.()
      }
    })

    ws.on('message', (data) => {
      if (!mux) return
      const buf = Buffer.isBuffer(data)
        ? data
        : Array.isArray(data)
          ? Buffer.concat(data)
          : Buffer.from(data)
      mux.receive(buf)
    })

    ws.once('error', (error) => {
      teardownSocket(error.message)
    })

    ws.once('close', (code, reason) => {
      const text = reason?.toString('utf8')
      teardownSocket(text ? `close ${code}: ${text}` : `close ${code}`)
    })
  }

  connect()

  return {
    mux: () => activeMux,
    ready: ready.promise,
    close() {
      if (closed) return
      closed = true
      clearTimers()
      activeMux?.destroy()
      activeMux = null
      if (activeWs) {
        try {
          activeWs.terminate()
        } catch {}
        activeWs = null
      }
      ready.reject(new Error('gateway WebSocket closed'))
    },
  }
}
