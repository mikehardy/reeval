// In-memory fake Vercel Sandbox REST API injected via `@vercel/sandbox`'s `fetch` option.
// Supports two runtimes:
// - `docker`: each fake Vercel Sandbox runs a real Linux container with `iptables` enforcing
//   `networkPolicy: 'deny-all'` and `/var/run/docker.sock` for pooled Docker-in-sandbox tests
//   (used by `test/sandbox-provider-conformance.test.ts`).
// - `local`: lightweight local-host runtime backed by a temp dir (no Docker needed; used by
//   fast unit tests in `test/vercel.test.ts`).
import { type ChildProcess, execFileSync, spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, posix } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { NODE_IMAGE } from '../../../sandbox-docker/src/build-image.ts'
import { readTar } from '../../../sandbox-docker/src/tarball.ts'
import type { VercelSandboxDescriptor } from '../../src/types.ts'

const DOCKER_CLI_IMAGE = 'docker:29-cli'
const DOCKER_SOCKET = '/var/run/docker.sock'

const VERCEL_VM_DOCKERFILE = `FROM ${NODE_IMAGE}
RUN apt-get update && apt-get install -y --no-install-recommends sudo curl git procps ca-certificates iptables util-linux && rm -rf /var/lib/apt/lists/*
RUN mkdir -m 1777 -p /var/crash /vercel/sandbox
COPY --from=${DOCKER_CLI_IMAGE} /usr/local/bin/docker /usr/local/libexec/docker/docker
COPY --from=${DOCKER_CLI_IMAGE} /usr/local/libexec/docker/cli-plugins/docker-buildx /usr/local/libexec/docker/cli-plugins/docker-buildx
RUN printf '%s\\n' '#!/bin/sh' \\
  'case "$1 $2" in "builder prune"|"image prune"|"system prune") exit 0;; esac' \\
  'exec /usr/local/libexec/docker/docker "$@"' > /usr/local/bin/docker \\
 && chmod +x /usr/local/bin/docker
CMD ["sleep", "infinity"]
`

export const VERCEL_VM_IMAGE = `reeval-fake-vercel-vm:${createHash('sha256').update(VERCEL_VM_DOCKERFILE).digest('hex').slice(0, 12)}`
export const VERCEL_VM_LABEL = 'reeval.test.fake-vercel-vm'

/** Builds the fake Vercel VM Docker image unless it already exists locally. */
export function buildFakeVercelVmImage(): void {
  try {
    execFileSync('docker', ['image', 'inspect', VERCEL_VM_IMAGE], { stdio: 'ignore' })
    return
  } catch {}
  execFileSync('docker', ['build', '-q', '-t', VERCEL_VM_IMAGE, '-'], {
    input: VERCEL_VM_DOCKERFILE,
    stdio: ['pipe', 'ignore', 'inherit'],
  })
}

export const vercelSandbox = (
  overrides: Partial<VercelSandboxDescriptor> = {},
): VercelSandboxDescriptor => ({
  kind: 'vercel',
  prefix: 'reeval',
  ...overrides,
})

type FakeCmd = {
  id: string
  name: string
  args: string[]
  cwd: string
  sessionId: string
  startedAt: number
  exitCode: number | null
  logs: Array<{ stream: 'stdout' | 'stderr'; data: string }>
  listeners: Set<(entry: { stream: 'stdout' | 'stderr'; data: string } | null) => void>
  done: Promise<number>
  kill: (signal?: string) => void
}

type FakeSandbox = {
  name: string
  sessionId: string
  status: 'running' | 'stopped'
  region: string
  vcpus: number
  memory: number
  timeout: number
  createdAt: number
  updatedAt: number
  networkPolicy: { mode: 'allow-all' | 'deny-all' }
  tags: Record<string, string>
  ports: number[]
  routes: Array<{ url: string; subdomain: string; port: number }>
  sourceSnapshotId?: string
  containerId?: string
  localDir?: string
  commands: Map<string, FakeCmd>
}

type FakeSnapshot = {
  id: string
  name: string
  sourceSessionId: string
  region: string
  status: 'created' | 'deleted' | 'failed'
  sizeBytes: number
  createdAt: number
  updatedAt: number
}

export type FakeVercelOptions = {
  runtime?: 'docker' | 'local'
  token?: string
  teamId?: string
  projectId?: string
  /** If true, `GET /v2/projects/reeval-sandbox` returns 404 initially so POST auto-creates it. */
  missingProjectInitially?: boolean
  /** Regions that fail sandbox creation with HTTP 503 capacity error. */
  capacityFailRegions?: string[]
  /** Number of initial POST /v3/sandboxes calls to reject with HTTP 429 + Retry-After. */
  rateLimitCreates?: number
  /** Extra delay (ms) added during sandbox creation (used by conformance mid-boot abort test). */
  createDelayMs?: number
}

export type FakeVercel = {
  token: string
  teamId: string
  projectId: string
  fetch: typeof fetch
  requests: Array<{ method: string; path: string; body?: unknown }>
  created(): FakeSandbox[]
  live(): string[]
  snapshots(): FakeSnapshot[]
  projectsCreated(): string[]
  setCreateDelay(ms: number): void
  inMachine(name: string, script: string): string
  close(): Promise<void>
}

const jsonResponse = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  })

function dockerExec(
  args: string[],
  input?: Buffer | string,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn('docker', args, { stdio: ['pipe', 'pipe', 'pipe'] })
    const out: Buffer[] = []
    const err: Buffer[] = []
    child.stdout.on('data', (d: Buffer) => out.push(d))
    child.stderr.on('data', (d: Buffer) => err.push(d))
    child.once('error', reject)
    child.once('close', (code) =>
      resolve({
        code: code ?? 1,
        stdout: Buffer.concat(out).toString('utf8'),
        stderr: Buffer.concat(err).toString('utf8'),
      }),
    )
    child.stdin.on('error', () => {})
    if (input !== undefined) child.stdin.end(input)
    else child.stdin.end()
  })
}

async function applyContainerNetworkPolicy(
  containerId: string,
  mode: 'allow-all' | 'deny-all',
): Promise<void> {
  const script =
    mode === 'allow-all'
      ? 'iptables -F OUTPUT 2>/dev/null || true'
      : [
          'iptables -F OUTPUT 2>/dev/null || true',
          'iptables -A OUTPUT -o lo -j ACCEPT',
          'iptables -A OUTPUT -m state --state ESTABLISHED,RELATED -j ACCEPT',
          'iptables -A OUTPUT -j REJECT --reject-with icmp-port-unreachable',
        ].join(' && ')
  const res = await dockerExec(['exec', containerId, 'sh', '-c', script])
  if (res.code !== 0) {
    throw new Error(`failed to apply networkPolicy ${mode} in ${containerId}: ${res.stderr}`)
  }
}

/** Creates an in-memory fake Vercel Sandbox REST backend for `@vercel/sandbox`'s `fetch` option. */
export function fakeVercel(options: FakeVercelOptions = {}): FakeVercel {
  const runtime = options.runtime ?? 'local'
  const token = options.token ?? `vrc_test_${randomBytes(6).toString('hex')}`
  const teamId = options.teamId ?? 'team_test_123'
  let projectId = options.projectId ?? 'prj_test_123'
  const projects = new Map<string, string>()
  if (!options.missingProjectInitially) projects.set('reeval-sandbox', projectId)
  const createdProjects: string[] = []
  const capacityFail = new Set(options.capacityFailRegions ?? [])
  let rateLimitsRemaining = options.rateLimitCreates ?? 0
  let createDelayMs = options.createDelayMs ?? 0

  const sandboxesByName = new Map<string, FakeSandbox>()
  const sandboxesBySession = new Map<string, FakeSandbox>()
  const snapshotsById = new Map<string, FakeSnapshot>()
  const requests: Array<{ method: string; path: string; body?: unknown }> = []
  let seq = 0

  const toApiSession = (sbx: FakeSandbox) => ({
    id: sbx.sessionId,
    memory: sbx.memory,
    vcpus: sbx.vcpus,
    region: sbx.region,
    timeout: sbx.timeout,
    status: sbx.status,
    requestedAt: sbx.createdAt,
    startedAt: sbx.createdAt,
    createdAt: sbx.createdAt,
    updatedAt: sbx.updatedAt,
    cwd: '/vercel/sandbox',
    networkPolicy: sbx.networkPolicy,
    ...(sbx.sourceSnapshotId && { sourceSnapshotId: sbx.sourceSnapshotId }),
  })

  const toApiSandbox = (sbx: FakeSandbox) => ({
    name: sbx.name,
    persistent: false,
    region: sbx.region,
    vcpus: sbx.vcpus,
    memory: sbx.memory,
    timeout: sbx.timeout,
    networkPolicy: sbx.networkPolicy,
    createdAt: sbx.createdAt,
    updatedAt: sbx.updatedAt,
    currentSessionId: sbx.sessionId,
    status: sbx.status,
    cwd: '/vercel/sandbox',
    tags: sbx.tags,
  })

  const toApiCmd = (cmd: FakeCmd) => ({
    id: cmd.id,
    name: cmd.name,
    args: cmd.args,
    cwd: cmd.cwd,
    sessionId: cmd.sessionId,
    exitCode: cmd.exitCode,
    startedAt: cmd.startedAt,
  })

  const stopSandbox = async (sbx: FakeSandbox) => {
    sbx.status = 'stopped'
    sbx.updatedAt = Date.now()
    for (const cmd of sbx.commands.values()) cmd.kill('SIGKILL')
    if (sbx.containerId) {
      const cid = sbx.containerId
      sbx.containerId = undefined
      await dockerExec(['rm', '-f', cid]).catch(() => {})
    }
    if (sbx.localDir) {
      rmSync(sbx.localDir, { recursive: true, force: true })
      sbx.localDir = undefined
    }
  }

  const spawnInSandbox = (
    sbx: FakeSandbox,
    params: {
      command: string
      args?: string[]
      cwd?: string
      env?: Record<string, string>
      sudo?: boolean
    },
  ): FakeCmd => {
    const id = `cmd_${++seq}_${randomBytes(4).toString('hex')}`
    const cwd = params.cwd ?? '/vercel/sandbox'
    const args = params.args ?? []
    let child: ChildProcess
    if (runtime === 'docker') {
      if (!sbx.containerId) throw new Error(`sandbox ${sbx.name} has no running container`)
      const dockerArgs = ['exec', '-i']
      const hostEnv: NodeJS.ProcessEnv = { ...process.env }
      for (const [k, v] of Object.entries(params.env ?? {})) {
        dockerArgs.push('-e', k)
        hostEnv[k] = v
      }
      if (cwd) dockerArgs.push('-w', cwd)
      dockerArgs.push(sbx.containerId, params.command, ...args)
      child = spawn('docker', dockerArgs, { env: hostEnv, stdio: ['pipe', 'pipe', 'pipe'] })
    } else {
      // Local unit-test runtime: stub out VM-level dockerd/bootstrap/ws-bridge scripts so tests
      // stay fast and never touch the host's Docker daemon or bind local ports.
      const scriptArg = args.join(' ')
      if (
        (params.command === 'sh' &&
          (scriptArg.includes('dockerd') ||
            scriptArg.includes('/var/run/docker.pid') ||
            scriptArg.includes('/reeval/skel'))) ||
        (params.command === 'node' &&
          (scriptArg.includes('REEVAL_TUNNEL_SECRET') || scriptArg.includes('reeval-ws-probe')))
      ) {
        const stub: FakeCmd = {
          id,
          name: params.command,
          args,
          cwd,
          sessionId: sbx.sessionId,
          startedAt: Date.now(),
          exitCode: 0,
          logs: [],
          listeners: new Set(),
          done: Promise.resolve(0),
          kill: () => {},
        }
        sbx.commands.set(id, stub)
        return stub
      }
      const localCwd = sbx.localDir ?? tmpdir()
      child = spawn(params.command, args, {
        cwd: localCwd,
        env: { ...process.env, ...params.env },
        stdio: ['pipe', 'pipe', 'pipe'],
      })
    }
    child.stdin?.end()

    const logs: FakeCmd['logs'] = []
    const listeners = new Set<
      (entry: { stream: 'stdout' | 'stderr'; data: string } | null) => void
    >()
    const emit = (entry: { stream: 'stdout' | 'stderr'; data: string } | null) => {
      if (entry) logs.push(entry)
      for (const fn of listeners) fn(entry)
    }

    const cmd: FakeCmd = {
      id,
      name: params.command,
      args,
      cwd,
      sessionId: sbx.sessionId,
      startedAt: Date.now(),
      exitCode: null,
      logs,
      listeners,
      done: new Promise<number>((resolve) => {
        child.stdout?.on('data', (d: Buffer) =>
          emit({ stream: 'stdout', data: d.toString('utf8') }),
        )
        child.stderr?.on('data', (d: Buffer) =>
          emit({ stream: 'stderr', data: d.toString('utf8') }),
        )
        child.once('error', (err) => {
          emit({ stream: 'stderr', data: err.message })
          cmd.exitCode = 127
          emit(null)
          resolve(127)
        })
        child.once('close', (code) => {
          cmd.exitCode = code ?? 1
          emit(null)
          resolve(cmd.exitCode)
        })
      }),
      kill: () => {
        try {
          child.kill('SIGKILL')
        } catch {}
      },
    }
    sbx.commands.set(id, cmd)
    return cmd
  }

  const fakeFetch: typeof fetch = async (input, init) => {
    const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    const url = new URL(urlStr)
    const method = (init?.method ?? 'GET').toUpperCase()
    const path = url.pathname
    const headers = new Headers(init?.headers)
    const auth = headers.get('authorization')

    // Validate bearer token when token auth is used.
    if (auth && auth !== `Bearer ${token}`) {
      return jsonResponse({ error: { code: 'unauthorized', message: 'Invalid token' } }, 401)
    }

    let jsonBody: Record<string, unknown> | undefined
    const rawBody = init?.body
    const isJson = typeof rawBody === 'string' && !path.endsWith('/fs/write')
    if (isJson) {
      try {
        jsonBody = JSON.parse(rawBody) as Record<string, unknown>
      } catch {}
    }
    requests.push({ method, path, ...(jsonBody && { body: jsonBody }) })

    // 1. Project lookup & auto-create
    const projGet = /^\/v2\/projects\/([^/]+)$/.exec(path)
    if (method === 'GET' && projGet) {
      const name = decodeURIComponent(projGet[1]!)
      const existing = projects.get(name)
      if (!existing)
        return jsonResponse({ error: { code: 'not_found', message: 'Project not found' } }, 404)
      return jsonResponse({ id: existing, name })
    }
    if (method === 'POST' && path === '/v11/projects') {
      const name = String(jsonBody?.name ?? 'reeval-sandbox')
      const id = `prj_auto_${randomBytes(4).toString('hex')}`
      projects.set(name, id)
      projectId = id
      createdProjects.push(name)
      return jsonResponse({ id, name }, 200)
    }

    // 2. Create sandbox: POST /v3/sandboxes
    if (method === 'POST' && path === '/v3/sandboxes') {
      if (rateLimitsRemaining > 0) {
        rateLimitsRemaining--
        return jsonResponse(
          { error: { code: 'rate_limited', message: 'Too many requests' } },
          429,
          { 'retry-after': '0' },
        )
      }
      const region = String(jsonBody?.region ?? 'iad1')
      if (capacityFail.has(region)) {
        return jsonResponse(
          { error: { code: 'capacity', message: `Insufficient capacity in region ${region}` } },
          503,
        )
      }

      if (createDelayMs > 0) {
        await new Promise<void>((resolve, reject) => {
          const t = setTimeout(resolve, createDelayMs)
          init?.signal?.addEventListener(
            'abort',
            () => {
              clearTimeout(t)
              reject(init.signal?.reason)
            },
            { once: true },
          )
        })
      }

      const name = String(jsonBody?.name ?? `sbx-${++seq}-${randomBytes(4).toString('hex')}`)
      const sessionId = `ses_${++seq}_${randomBytes(4).toString('hex')}`
      const resSpec = (jsonBody?.resources ?? {}) as { vcpus?: number }
      const vcpus = resSpec.vcpus ?? 2
      const ports = Array.isArray(jsonBody?.ports) ? (jsonBody.ports as number[]) : []
      const np = jsonBody?.networkPolicy as { mode?: 'allow-all' | 'deny-all' } | string | undefined
      const mode: 'allow-all' | 'deny-all' =
        np === 'deny-all' || (typeof np === 'object' && np?.mode === 'deny-all')
          ? 'deny-all'
          : 'allow-all'
      const source = jsonBody?.source as { type?: string; snapshotId?: string } | undefined
      const now = Date.now()
      const routes: FakeSandbox['routes'] = []
      let containerId: string | undefined
      let localDir: string | undefined

      if (runtime === 'docker') {
        const portFlags = ports.flatMap((p) => ['-p', `127.0.0.1::${p}`])
        const hasSocket = (() => {
          try {
            statSync(DOCKER_SOCKET)
            return true
          } catch {
            return false
          }
        })()
        const started = await dockerExec([
          'run',
          '-d',
          '--rm',
          '--label',
          `${VERCEL_VM_LABEL}=${name}`,
          '--cap-add',
          'SYS_PTRACE',
          '--cap-add',
          'NET_ADMIN',
          '--security-opt',
          'apparmor=unconfined',
          ...(hasSocket ? ['-v', `${DOCKER_SOCKET}:/var/run/docker.sock`] : []),
          ...portFlags,
          VERCEL_VM_IMAGE,
        ])
        if (started.code !== 0) {
          return jsonResponse(
            { error: { code: 'internal', message: `docker run failed: ${started.stderr}` } },
            500,
          )
        }
        containerId = started.stdout.trim()
        for (const p of ports) {
          const mapped = await dockerExec(['port', containerId, `${p}/tcp`])
          const hostPort = Number(/:(\d+)\s*$/m.exec(mapped.stdout)?.[1])
          routes.push({
            port: p,
            subdomain: `127.0.0.1:${hostPort}`,
            url: `http://127.0.0.1:${hostPort}`,
          })
        }
        await applyContainerNetworkPolicy(containerId, mode)
      } else {
        localDir = join(tmpdir(), `reeval-fake-vercel-${name}-${randomBytes(4).toString('hex')}`)
        mkdirSync(localDir, { recursive: true })
        for (const p of ports) {
          routes.push({
            port: p,
            subdomain: `127.0.0.1:${p}`,
            url: `http://127.0.0.1:${p}`,
          })
        }
      }

      const sbx: FakeSandbox = {
        name,
        sessionId,
        status: 'running',
        region,
        vcpus,
        memory: vcpus * 2048,
        timeout: Number(jsonBody?.timeout ?? 300_000),
        createdAt: now,
        updatedAt: now,
        networkPolicy: { mode },
        tags: (jsonBody?.tags as Record<string, string>) ?? {},
        ports,
        routes,
        ...(source?.snapshotId && { sourceSnapshotId: source.snapshotId }),
        containerId,
        localDir,
        commands: new Map(),
      }
      sandboxesByName.set(name, sbx)
      sandboxesBySession.set(sessionId, sbx)
      return jsonResponse({
        sandbox: toApiSandbox(sbx),
        session: toApiSession(sbx),
        routes: sbx.routes,
      })
    }

    // 3. List sandboxes: GET /v2/sandboxes
    if (method === 'GET' && path === '/v2/sandboxes') {
      const namePrefix = url.searchParams.get('namePrefix')
      const tagFilters = url.searchParams.getAll('tags')
      const items = [...sandboxesByName.values()].filter((s) => {
        if (namePrefix && !s.name.startsWith(namePrefix)) return false
        for (const tf of tagFilters) {
          const sep = tf.includes(':') ? ':' : '='
          const idx = tf.indexOf(sep)
          if (idx > 0) {
            const k = tf.slice(0, idx)
            const v = tf.slice(idx + 1)
            if (s.tags[k] !== v) return false
          }
        }
        return true
      })
      return jsonResponse({
        sandboxes: items.map(toApiSandbox),
        pagination: { count: items.length, next: null },
      })
    }

    // 4. List snapshots: GET /v2/sandboxes/snapshots
    if (method === 'GET' && path === '/v2/sandboxes/snapshots') {
      const name = url.searchParams.get('name')
      const items = [...snapshotsById.values()].filter((s) => !name || s.name === name)
      return jsonResponse({
        snapshots: items.map((s) => ({
          id: s.id,
          sourceSessionId: s.sourceSessionId,
          region: s.region,
          regions: [s.region],
          status: s.status,
          sizeBytes: s.sizeBytes,
          createdAt: s.createdAt,
          updatedAt: s.updatedAt,
        })),
        pagination: { count: items.length, next: null },
      })
    }

    // 5. Get/delete snapshot: /v2/sandboxes/snapshots/:id
    const snapMatch = /^\/v2\/sandboxes\/snapshots\/([^/]+)$/.exec(path)
    if (snapMatch) {
      const snap = snapshotsById.get(decodeURIComponent(snapMatch[1]!))
      if (!snap) return jsonResponse({ error: { code: 'not_found', message: 'Not found' } }, 404)
      if (method === 'DELETE') snap.status = 'deleted'
      return jsonResponse({
        snapshot: {
          id: snap.id,
          sourceSessionId: snap.sourceSessionId,
          region: snap.region,
          regions: [snap.region],
          status: snap.status,
          sizeBytes: snap.sizeBytes,
          createdAt: snap.createdAt,
          updatedAt: snap.updatedAt,
        },
      })
    }

    // 6. Session routes: /v2/sandboxes/sessions/:sessionId/...
    const sesMatch = /^\/v2\/sandboxes\/sessions\/([^/]+)(?:\/(.*))?$/.exec(path)
    if (sesMatch) {
      const sessionId = decodeURIComponent(sesMatch[1]!)
      const rest = sesMatch[2] ?? ''
      const sbx = sandboxesBySession.get(sessionId)
      if (!sbx)
        return jsonResponse({ error: { code: 'not_found', message: 'Session not found' } }, 404)

      if (method === 'GET' && rest === '') {
        return jsonResponse({ session: toApiSession(sbx), routes: sbx.routes })
      }
      if (method === 'POST' && rest === 'stop') {
        await stopSandbox(sbx)
        return jsonResponse({ session: toApiSession(sbx), sandbox: toApiSandbox(sbx) })
      }
      if (method === 'POST' && rest === 'extend-timeout') {
        const inc = Number(jsonBody?.duration ?? 0)
        sbx.timeout += inc
        sbx.updatedAt = Date.now()
        return jsonResponse({ session: toApiSession(sbx) })
      }
      if (method === 'POST' && rest === 'network-policy') {
        const mode = (jsonBody?.mode === 'deny-all' ? 'deny-all' : 'allow-all') as
          | 'allow-all'
          | 'deny-all'
        sbx.networkPolicy = { mode }
        if (runtime === 'docker' && sbx.containerId) {
          await applyContainerNetworkPolicy(sbx.containerId, mode)
        }
        return jsonResponse({ session: toApiSession(sbx) })
      }
      if (method === 'POST' && rest === 'snapshot') {
        const snap: FakeSnapshot = {
          id: `snap_${++seq}_${randomBytes(4).toString('hex')}`,
          name: sbx.name,
          sourceSessionId: sbx.sessionId,
          region: sbx.region,
          status: 'created',
          sizeBytes: 1024 * 1024,
          createdAt: Date.now(),
          updatedAt: Date.now(),
        }
        snapshotsById.set(snap.id, snap)
        await stopSandbox(sbx)
        return jsonResponse({
          snapshot: {
            id: snap.id,
            sourceSessionId: snap.sourceSessionId,
            region: snap.region,
            regions: [snap.region],
            status: snap.status,
            sizeBytes: snap.sizeBytes,
            createdAt: snap.createdAt,
            updatedAt: snap.updatedAt,
          },
          session: toApiSession(sbx),
        })
      }

      // Run command: POST /cmd
      if (method === 'POST' && rest === 'cmd') {
        const cmd = spawnInSandbox(sbx, {
          command: String(jsonBody?.command ?? ''),
          args: Array.isArray(jsonBody?.args) ? (jsonBody.args as string[]) : [],
          cwd: typeof jsonBody?.cwd === 'string' ? jsonBody.cwd : undefined,
          env: (jsonBody?.env as Record<string, string>) ?? undefined,
          sudo: Boolean(jsonBody?.sudo),
        })
        if (jsonBody?.wait) {
          const streamLogs = Boolean(jsonBody?.logs)
          const encoder = new TextEncoder()
          const body = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(encoder.encode(`${JSON.stringify({ command: toApiCmd(cmd) })}\n`))
              const onEntry = (entry: { stream: 'stdout' | 'stderr'; data: string } | null) => {
                if (entry === null) {
                  cmd.listeners.delete(onEntry)
                  try {
                    controller.enqueue(
                      encoder.encode(`${JSON.stringify({ command: toApiCmd(cmd) })}\n`),
                    )
                    controller.close()
                  } catch {}
                  return
                }
                if (streamLogs) {
                  try {
                    controller.enqueue(encoder.encode(`${JSON.stringify(entry)}\n`))
                  } catch {}
                }
              }
              if (cmd.exitCode !== null) {
                if (streamLogs) {
                  for (const entry of cmd.logs) {
                    controller.enqueue(encoder.encode(`${JSON.stringify(entry)}\n`))
                  }
                }
                controller.enqueue(
                  encoder.encode(`${JSON.stringify({ command: toApiCmd(cmd) })}\n`),
                )
                controller.close()
              } else {
                for (const entry of cmd.logs) {
                  if (streamLogs) controller.enqueue(encoder.encode(`${JSON.stringify(entry)}\n`))
                }
                cmd.listeners.add(onEntry)
              }
            },
          })
          return new Response(body, {
            status: 200,
            headers: { 'content-type': 'application/x-ndjson' },
          })
        }
        return jsonResponse({ command: toApiCmd(cmd) })
      }

      // Command logs / wait / kill
      const cmdMatch = /^cmd\/([^/]+)(?:\/(logs|kill))?$/.exec(rest)
      if (cmdMatch) {
        const cmdId = decodeURIComponent(cmdMatch[1]!)
        const sub = cmdMatch[2]
        const cmd = sbx.commands.get(cmdId)
        if (!cmd)
          return jsonResponse({ error: { code: 'not_found', message: 'Command not found' } }, 404)
        if (method === 'POST' && sub === 'kill') {
          cmd.kill('SIGKILL')
          return jsonResponse({ command: toApiCmd(cmd) })
        }
        if (method === 'GET' && sub === 'logs') {
          const encoder = new TextEncoder()
          const body = new ReadableStream<Uint8Array>({
            start(controller) {
              for (const entry of cmd.logs) {
                controller.enqueue(encoder.encode(`${JSON.stringify(entry)}\n`))
              }
              if (cmd.exitCode !== null) {
                controller.close()
                return
              }
              const onEntry = (entry: { stream: 'stdout' | 'stderr'; data: string } | null) => {
                if (entry === null) {
                  cmd.listeners.delete(onEntry)
                  try {
                    controller.close()
                  } catch {}
                  return
                }
                try {
                  controller.enqueue(encoder.encode(`${JSON.stringify(entry)}\n`))
                } catch {}
              }
              cmd.listeners.add(onEntry)
            },
          })
          return new Response(body, {
            status: 200,
            headers: { 'content-type': 'application/x-ndjson' },
          })
        }
        if (method === 'GET' && !sub) {
          if (url.searchParams.get('wait') === 'true') {
            await cmd.done
          }
          return jsonResponse({ command: toApiCmd(cmd) })
        }
      }

      // Filesystem routes: fs/write, fs/read, fs/mkdir
      if (method === 'POST' && rest === 'fs/mkdir') {
        const target = String(jsonBody?.path ?? '')
        if (runtime === 'docker' && sbx.containerId) {
          await dockerExec(['exec', sbx.containerId, 'mkdir', '-p', target])
        } else if (sbx.localDir) {
          mkdirSync(join(sbx.localDir, target.replace(/^\/+/, '')), { recursive: true })
        }
        return jsonResponse({})
      }

      if (method === 'POST' && rest === 'fs/write') {
        const cwdHeader = headers.get('x-cwd') || '/vercel/sandbox'
        let gzBuf: Buffer
        if (rawBody instanceof Uint8Array) {
          gzBuf = Buffer.from(rawBody)
        } else if (rawBody instanceof ArrayBuffer) {
          gzBuf = Buffer.from(rawBody)
        } else if (rawBody && typeof (rawBody as ReadableStream).getReader === 'function') {
          const chunks: Uint8Array[] = []
          const reader = (rawBody as ReadableStream<Uint8Array>).getReader()
          for (;;) {
            const { done, value } = await reader.read()
            if (done) break
            if (value) chunks.push(value)
          }
          gzBuf = Buffer.concat(chunks)
        } else {
          gzBuf = Buffer.from(String(rawBody ?? ''))
        }
        const tarBuf = gunzipSync(gzBuf)
        if (runtime === 'docker' && sbx.containerId) {
          await dockerExec(
            [
              'exec',
              '-i',
              sbx.containerId,
              'sh',
              '-c',
              `mkdir -p "$1" && tar -xf - -C "$1"`,
              'sh',
              cwdHeader,
            ],
            tarBuf,
          )
        } else if (sbx.localDir) {
          for (const entry of readTar(tarBuf)) {
            if (entry.type !== 'file') continue
            const abs = posix.resolve(cwdHeader, entry.path).replace(/^\/+/, '')
            const dest = join(sbx.localDir, abs)
            mkdirSync(dirname(dest), { recursive: true })
            writeFileSync(dest, entry.data)
          }
        }
        return jsonResponse({})
      }

      if (method === 'POST' && rest === 'fs/read') {
        const target = posix.resolve(
          String(jsonBody?.cwd ?? '/vercel/sandbox'),
          String(jsonBody?.path ?? ''),
        )
        if (runtime === 'docker' && sbx.containerId) {
          const res = await new Promise<{ code: number; stdout: Buffer }>((resolve) => {
            const child = spawn('docker', ['exec', sbx.containerId!, 'cat', '--', target], {
              stdio: ['ignore', 'pipe', 'ignore'],
            })
            const chunks: Buffer[] = []
            child.stdout.on('data', (d: Buffer) => chunks.push(d))
            child.once('close', (code) =>
              resolve({ code: code ?? 1, stdout: Buffer.concat(chunks) }),
            )
          })
          if (res.code !== 0) {
            return jsonResponse({ error: { code: 'not_found', message: 'File not found' } }, 404)
          }
          return new Response(new Uint8Array(res.stdout), {
            status: 200,
            headers: { 'content-type': 'application/octet-stream' },
          })
        }
        if (sbx.localDir) {
          try {
            const data = readFileSync(join(sbx.localDir, target.replace(/^\/+/, '')))
            return new Response(new Uint8Array(data), {
              status: 200,
              headers: { 'content-type': 'application/octet-stream' },
            })
          } catch {
            return jsonResponse({ error: { code: 'not_found', message: 'File not found' } }, 404)
          }
        }
      }
    }

    // 7. Get / update / delete sandbox by name: /v2/sandboxes/:name
    const byName = /^\/v2\/sandboxes\/([^/]+)$/.exec(path)
    if (byName) {
      const name = decodeURIComponent(byName[1]!)
      const sbx = sandboxesByName.get(name)
      if (!sbx)
        return jsonResponse({ error: { code: 'not_found', message: 'Sandbox not found' } }, 404)
      if (method === 'GET') {
        return jsonResponse({
          sandbox: toApiSandbox(sbx),
          session: toApiSession(sbx),
          routes: sbx.routes,
        })
      }
      if (method === 'DELETE') {
        await stopSandbox(sbx)
        return jsonResponse({ sandbox: toApiSandbox(sbx) })
      }
      if (method === 'PATCH') {
        return jsonResponse({ sandbox: toApiSandbox(sbx), routes: sbx.routes })
      }
    }

    return jsonResponse(
      { error: { code: 'not_found', message: `Unhandled fake Vercel route: ${method} ${path}` } },
      404,
    )
  }

  return {
    token,
    teamId,
    projectId,
    fetch: fakeFetch,
    requests,
    created: () => [...sandboxesByName.values()],
    live: () =>
      [...sandboxesByName.values()].filter((s) => s.status === 'running').map((s) => s.name),
    snapshots: () => [...snapshotsById.values()],
    projectsCreated: () => [...createdProjects],
    setCreateDelay(ms: number) {
      createDelayMs = ms
    },
    inMachine(name: string, script: string): string {
      const sbx = sandboxesByName.get(name)
      if (!sbx?.containerId) throw new Error(`no container for ${name}`)
      return execFileSync('docker', ['exec', sbx.containerId, 'sh', '-c', script]).toString()
    },
    async close() {
      await Promise.all([...sandboxesByName.values()].map((s) => stopSandbox(s)))
    },
  }
}
