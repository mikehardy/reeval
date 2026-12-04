import { createHash, randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { connect } from 'node:net'
import { dirname } from 'node:path'
import { hashContext } from './build-image.ts'
import { docker, dockerOk, imageInfo, removeContainerDetached } from './docker-cli.ts'
import type { Engine } from './engine.ts'
import { LABEL } from './image.ts'
import { ownerLabel } from './orphans.ts'
import { cpuLimit, DEFAULT_LIMITS, memorySwap } from './session.ts'
import { safeTarPath, writeTar } from './tarball.ts'

/** The DNS suffix a service answers under on its trial's network. */
export const SERVICE_DOMAIN = 'reeval.internal'

const NAME = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/

/** A fresh per-trial nonce for {@link serviceNetworkName} and {@link serviceContainerName}. */
export const serviceNonce = () => randomBytes(6).toString('hex')

/** The per-trial internal network's name. */
export const serviceNetworkName = (nonce: string) => `reeval-net-${nonce}`

/** A service container's name; throws for a name that isn't a DNS label. */
export function serviceContainerName(nonce: string, name: string): string {
  if (!NAME.test(name)) throw new Error(`not a valid service name: ${JSON.stringify(name)}`)
  return `reeval-service-${nonce}-${name}`
}

/** A service's hostname on its trial's network. */
export const serviceHost = (name: string) => `${name}.${SERVICE_DOMAIN}`

/** The tag a service's Dockerfile builds to: a hash of the Dockerfile and its build context. */
export function serviceImageTag(dockerfile: string, context = dirname(dockerfile)): string {
  const hash = createHash('sha256').update(readFileSync(dockerfile)).update('\0')
  return `reeval-service:${hashContext(hash, context, dockerfile).digest('hex').slice(0, 16)}`
}

/** Where a service's image comes from. */
export type ServiceImageSource = { image: string } | { dockerfile: string; context?: string }

/** Pulls a service's image if it's missing, or builds its Dockerfile once per content; returns the ref. */
export async function serviceImage(
  source: ServiceImageSource,
  options: { engine?: Engine; signal?: AbortSignal } = {},
): Promise<string> {
  const { engine, signal } = options
  if ('image' in source) {
    if (!(await imageInfo(source.image, engine))) {
      await dockerOk(['pull', '--quiet', source.image], { engine, signal })
    }
    return source.image
  }
  const context = source.context ?? dirname(source.dockerfile)
  const tag = serviceImageTag(source.dockerfile, context)
  if (await imageInfo(tag, engine)) return tag
  const build = await docker(
    [
      'build',
      '--progress',
      'plain',
      '--label',
      `${LABEL.managed}=image`,
      '--label',
      `${LABEL.key}=${tag}`,
      '--file',
      source.dockerfile,
      '--tag',
      tag,
      context,
    ],
    { engine, signal },
  )
  if (build.exitCode !== 0) {
    const output = `${build.stdout.toString('utf8')}${build.stderr}`.trimEnd()
    throw new Error(
      `Building service image ${source.dockerfile} failed:\n${output.split('\n').slice(-20).join('\n')}`,
    )
  }
  return tag
}

const labelArgs = (labels: Record<string, string>) =>
  Object.entries(labels).flatMap(([k, v]) => ['--label', `${k}=${v}`])

/** Creates the trial's `--internal` network, labeled as reeval's; returns its name. */
export async function createServiceNetwork(
  nonce: string,
  options: { labels?: Record<string, string>; engine?: Engine; signal?: AbortSignal } = {},
): Promise<string> {
  const name = serviceNetworkName(nonce)
  const labels = { [LABEL.managed]: 'true', [LABEL.owner]: ownerLabel(), ...options.labels }
  await dockerOk(['network', 'create', '--internal', ...labelArgs(labels), name], options)
  return name
}

/** What {@link startService} runs. */
export type ServiceContainerOptions = {
  nonce: string
  name: string
  image: string
  /** The port the service listens on, published on 127.0.0.1. */
  port: number
  env?: Record<string, string>
  /** Run with `/bin/sh -c` in place of the image's entrypoint. */
  command?: string
  /** File contents by absolute path in the container, copied in before it starts. */
  files?: Record<string, string | Uint8Array>
  /** Added to the managed, owner and service labels, such as {@link LABEL.run}. */
  labels?: Record<string, string>
  engine?: Engine
  signal?: AbortSignal
}

/** The `docker create` arguments for a service; `cpus` is already capped to the host. */
export function serviceCreateArgs(o: ServiceContainerOptions, cpus: string): string[] {
  const labels = {
    [LABEL.managed]: 'true',
    [LABEL.owner]: ownerLabel(),
    ...o.labels,
    [LABEL.service]: o.name,
  }
  return [
    'create',
    '--name',
    serviceContainerName(o.nonce, o.name),
    '--network',
    'bridge',
    ...labelArgs(labels),
    ...Object.keys(o.env ?? {}).flatMap((k) => ['--env', k]),
    '--memory',
    String(DEFAULT_LIMITS.memory),
    '--memory-swap',
    memorySwap(DEFAULT_LIMITS),
    '--pids-limit',
    String(DEFAULT_LIMITS.pids),
    '--cpus',
    cpus,
    '--security-opt',
    'no-new-privileges',
    '--publish',
    `127.0.0.1::${o.port}`,
    ...(o.command ? ['--entrypoint', '/bin/sh', o.image, '-c', o.command] : [o.image]),
  ]
}

/** A tar of `files` rooted at `/`; throws for a path that isn't absolute or climbs out. */
export function serviceFilesTar(files: Record<string, string | Uint8Array>): Buffer {
  const mtime = Math.floor(Date.now() / 1000)
  return writeTar(
    Object.entries(files).map(([path, content]) => {
      const rel = path.startsWith('/') ? safeTarPath(path.slice(1)) : null
      if (!rel) throw new Error(`not an absolute service file path: ${JSON.stringify(path)}`)
      return { type: 'file', path: rel, mode: 0o644, mtime, data: Buffer.from(content) }
    }),
  )
}

/** A started service container. */
export type StartedService = { id: string; container: string; hostPort: number }

/**
 * Creates a service's container on `bridge`, copies its files in, joins it to `network` as
 * {@link serviceHost}, starts it and reads its published port. A container that joins `bridge`
 * only after it starts gets no published port, so every join comes first.
 */
export async function startService(
  network: string,
  o: ServiceContainerOptions,
): Promise<StartedService> {
  const { engine, signal } = o
  const container = serviceContainerName(o.nonce, o.name)
  const args = serviceCreateArgs(o, await cpuLimit(DEFAULT_LIMITS.cpus, engine))
  const id = await dockerOk(args, { engine, signal, env: o.env ?? {} })
  if (o.files && Object.keys(o.files).length) {
    await dockerOk(['cp', '-', `${id}:/`], { engine, signal, input: serviceFilesTar(o.files) })
  }
  await dockerOk(['network', 'connect', '--alias', serviceHost(o.name), network, id], {
    engine,
    signal,
  })
  await dockerOk(['start', id], { engine, signal })
  const ports = await dockerOk(['port', id, `${o.port}/tcp`], { engine, signal })
  const hostPort = Number(/^127\.0\.0\.1:(\d+)$/m.exec(ports)?.[1])
  if (!hostPort) throw new Error(`service ${o.name} published no port for ${o.port}: ${ports}`)
  return { id, container, hostPort }
}

/** The last `tail` lines a service wrote, stdout and stderr interleaved in time order. */
export async function serviceLogs(
  container: string,
  options: { tail?: number; engine?: Engine } = {},
): Promise<string> {
  const r = await docker(
    ['logs', '--timestamps', '--tail', String(options.tail ?? 200), container],
    { engine: options.engine },
  )
  if (r.exitCode !== 0) return ''
  const lines = [...r.stdout.toString('utf8').split('\n'), ...r.stderr.split('\n')]
    .filter(Boolean)
    .map((line) => {
      const space = line.indexOf(' ')
      return { at: line.slice(0, space), text: line.slice(space + 1) }
    })
  return lines
    .sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0))
    .map((l) => `${l.text}\n`)
    .join('')
}

/** Runs `/bin/sh -c command` in a running service, for its `setup` and `ready.command`. */
export async function serviceExec(
  container: string,
  command: string,
  options: { engine?: Engine; signal?: AbortSignal } = {},
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const r = await docker(['exec', container, '/bin/sh', '-c', command], options)
  return { exitCode: r.exitCode, stdout: r.stdout.toString('utf8'), stderr: r.stderr }
}

/** Removes service containers, by id or name, then their network; a missing one counts as removed. */
export async function removeServices(
  o: { containers: readonly string[]; network?: string },
  engine?: Engine,
): Promise<void> {
  await Promise.all(o.containers.map((c) => removeContainerDetached(c, engine)))
  if (!o.network) return
  const r = await docker(['network', 'rm', o.network], { engine })
  if (r.exitCode !== 0 && !/not found|no such network/i.test(r.stderr)) {
    throw new Error(`removing network ${o.network} failed: ${r.stderr.trim()}`)
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

function tcpOpen(port: number, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host: '127.0.0.1', port, timeout: timeoutMs })
    const done = (open: boolean) => {
      socket.destroy()
      resolve(open)
    }
    socket.once('connect', () => done(true))
    socket.once('timeout', () => done(false))
    socket.once('error', () => done(false))
  })
}

/** A service's exit code once its container has stopped; null while it runs or can't be inspected. */
export async function serviceExited(
  container: string,
  options: { engine?: Engine; signal?: AbortSignal } = {},
): Promise<number | null> {
  const r = await docker(
    ['container', 'inspect', '--format', '{{.State.Running}} {{.State.ExitCode}}', container],
    options,
  )
  const m = /^(true|false) (-?\d+)$/.exec(r.stdout.toString('utf8').trim())
  return r.exitCode === 0 && m?.[1] === 'false' ? Number(m[2]) : null
}

/** How {@link waitForService} ended: ready, or not, with the exit code of a service that stopped. */
export type ServiceWait = { ready: true } | { ready: false; exitCode: number | null }

/**
 * Polls a service on its host port until `GET http://127.0.0.1:<port><path>` answers 2xx (or,
 * without `path`, a TCP connect succeeds), up to `timeoutMs`. With `container`, a service that
 * stops ends the wait at once with its exit code.
 */
export async function waitForService(o: {
  port: number
  path?: string
  timeoutMs: number
  intervalMs?: number
  container?: string
  engine?: Engine
  signal?: AbortSignal
}): Promise<ServiceWait> {
  const deadline = Date.now() + o.timeoutMs
  const attempt = async () => {
    const left = Math.max(1, Math.min(2000, deadline - Date.now()))
    if (o.path === undefined) return tcpOpen(o.port, left)
    const signal = AbortSignal.any([AbortSignal.timeout(left), ...(o.signal ? [o.signal] : [])])
    const res = await fetch(`http://127.0.0.1:${o.port}${o.path}`, { signal }).catch(() => null)
    await res?.body?.cancel()
    return !!res?.ok
  }
  while (!o.signal?.aborted) {
    if (await attempt()) return { ready: true }
    if (o.container !== undefined) {
      const exitCode = await serviceExited(o.container, { engine: o.engine })
      if (exitCode !== null) return { ready: false, exitCode }
    }
    if (Date.now() >= deadline) break
    await sleep(o.intervalMs ?? 250)
  }
  return { ready: false, exitCode: null }
}
