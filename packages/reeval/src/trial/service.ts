import { existsSync, readFileSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  createServiceNetwork,
  type Engine,
  imageInfo,
  LABEL,
  removeServices,
  type ServiceImageSource,
  type ServiceWait,
  type StartedService,
  serviceContainerName,
  serviceExec,
  serviceExited,
  serviceHost,
  serviceImage,
  serviceLogs,
  serviceNetworkName,
  serviceNonce,
  startService,
  waitForService,
} from '@reeval/sandbox-docker'
import { shellQuote } from '@reeval/sandbox-docker/process'
import { parseDuration } from '../config.ts'
import { got } from '../contract/shared.ts'
import { debugLog } from '../debug/trial.ts'
import { isSecret } from '../environment.ts'
import { UsageError } from '../errors.ts'
import { isObjectLike } from '../object.ts'
import { redactSecrets, registerSecret } from '../redact.ts'
import { composeLabels } from '../sandbox/labels.ts'
import { InfraError, type Sandbox } from '../sandbox/types.ts'
import { heldSecret } from '../secrets-file.ts'
import { clip, formatDuration } from '../text.ts'
import type { SandboxDescriptor, Service, ServiceHandle, ServiceRecord } from '../types.ts'
import type { Trial } from './state.ts'

const DEFAULT_READY_TIMEOUT = '60s'
const LOG_LINES = 5000
const READY_LOG_LINES = 20

/** One trial's services: started before its environment resolves, removed at its teardown. */
export type TrialServices = {
  /** Each started service's address as the sandbox sees it, by name. */
  readonly urls: ReadonlyMap<string, string>
  /** Starts every declared service and waits until each is ready. */
  start(signal: AbortSignal): Promise<void>
  /** Joins the sandbox to the services' network, checks it reaches each, then runs their `setup`. */
  attach(box: Sandbox, signal: AbortSignal): Promise<void>
  /** A started service's handle, the same object on every call. */
  handle(name: string): ServiceHandle
  /** Saves each service's log, redacted, then removes the services; idempotent. */
  teardown(): Promise<void>
  /** Removes the services' network once the sandbox has left it; idempotent. */
  removeNetwork(): Promise<void>
  /** Each service that was ready, in start order, for the trial's record. */
  records(): ServiceRecord[]
}

/** The {@link TrialServices} of a trial in `sandbox`, its logs saved under `logDir`. */
export function trialServices(o: {
  services: readonly Service[]
  sandbox: SandboxDescriptor
  runId: string
  trial: string
  logDir: string
}): TrialServices {
  const { services } = o
  const onHost = o.sandbox.kind === 'fake'
  const engine: Engine | undefined = o.sandbox.kind === 'docker' ? o.sandbox.engine : undefined
  const nonce = serviceNonce()
  const network = serviceNetworkName(nonce)
  const labels = { [LABEL.run]: o.runId, ...composeLabels(o.runId, o.trial) }
  const started = new Map<string, StartedService>()
  /** Services that stopped before they were ready: their logs are kept too. */
  const exited = new Set<string>()
  const urls = new Map<string, string>()
  const handles = new Map<string, ServiceHandle>()
  const logs = new Map<string, string>()
  const stopping = new Map<string, Promise<void>>()
  const records = new Map<string, Omit<ServiceRecord, 'stoppedBy'>>()
  const stoppedBy = new Map<string, ServiceRecord['stoppedBy']>()
  let starting: Promise<void> | undefined
  let tearing: Promise<void> | undefined
  let removing: Promise<void> | undefined

  const stop = (name: string, by: ServiceRecord['stoppedBy']): Promise<void> => {
    let stopped = stopping.get(name)
    if (!stopped) {
      stoppedBy.set(name, by)
      const container = serviceContainerName(nonce, name)
      stopped = (async () => {
        if (started.has(name) || exited.has(name)) {
          logs.set(name, await serviceLogs(container, { tail: LOG_LINES, engine }))
        }
        await removeServices({ containers: [container] }, engine)
      })()
      stopping.set(name, stopped)
    }
    return stopped
  }

  const exitedError = async (name: string, exitCode: number): Promise<InfraError> => {
    exited.add(name)
    const container = serviceContainerName(nonce, name)
    const tail = await serviceLogs(container, { tail: READY_LOG_LINES, engine })
    return new InfraError(
      `Service ${name} exited ${exitCode} before it was ready.${tail ? ` Its last log lines:\n${redactSecrets(tail).trimEnd()}` : ' It wrote no log.'}`,
    )
  }

  async function startOne(svc: Service, signal: AbortSignal): Promise<void> {
    const at = performance.now()
    const image = await serviceImage(imageSource(svc), { engine, signal })
    const digest = (await imageInfo(image, engine))?.repoDigests[0]?.split('@')[1]
    const startedAt = new Date().toISOString()
    const created = performance.now()
    const container = serviceContainerName(nonce, svc.name)
    const s = await startService(network, {
      nonce,
      name: svc.name,
      image,
      port: svc.port,
      env: serviceEnv(svc),
      ...(svc.command !== undefined && { command: svc.command }),
      ...(svc.files && { files: serviceFiles(svc) }),
      labels,
      engine,
      signal,
    }).catch(async (error: unknown) => {
      // A service that exits at once has no published port to read.
      const exitCode = await serviceExited(container, { engine })
      throw exitCode === null ? error : await exitedError(svc.name, exitCode)
    })
    started.set(svc.name, s)
    const timeoutMs = parseDuration(svc.ready?.timeout ?? DEFAULT_READY_TIMEOUT)
    const command = svc.ready?.command
    const wait =
      command !== undefined
        ? await commandReady(s.container, command, timeoutMs, engine, signal)
        : await waitForService({
            port: s.hostPort,
            ...(svc.ready?.path !== undefined && { path: svc.ready.path }),
            timeoutMs,
            container: s.container,
            engine,
            signal,
          })
    signal.throwIfAborted()
    if (!wait.ready && wait.exitCode !== null) throw await exitedError(svc.name, wait.exitCode)
    if (!wait.ready) {
      const probe =
        command !== undefined
          ? `ready.command ${JSON.stringify(clip(redactSecrets(command), 80))} never exited 0`
          : svc.ready?.path !== undefined
            ? `GET ${svc.ready.path} on port ${svc.port} never answered 2xx`
            : `port ${svc.port} never accepted a connection`
      const tail = await serviceLogs(s.container, { tail: READY_LOG_LINES, engine })
      throw new InfraError(
        `Service ${svc.name} wasn't ready after ${formatDuration(timeoutMs)}: ${probe}.${tail ? ` Its last log lines:\n${redactSecrets(tail).trimEnd()}` : ' It wrote no log.'}`,
      )
    }
    records.set(svc.name, {
      name: svc.name,
      image,
      ...(digest !== undefined && { digest }),
      startedAt,
      readyMs: Math.round(performance.now() - created),
    })
    const hostUrl = `http://127.0.0.1:${s.hostPort}`
    const host = onHost ? '127.0.0.1' : serviceHost(svc.name)
    const port = onHost ? s.hostPort : svc.port
    const url = `http://${host}:${port}`
    urls.set(svc.name, url)
    handles.set(
      svc.name,
      Object.freeze({
        name: svc.name,
        url,
        hostUrl,
        host,
        port,
        stop: () => stop(svc.name, 'stop'),
      }),
    )
    debugLog(
      'container',
      `service ${svc.name} ready in ${formatDuration(performance.now() - at)} · ${url}${onHost ? '' : ` · ${hostUrl} from the runner`}`,
    )
  }

  const teardown = (): Promise<void> => {
    tearing ??= (async () => {
      if (!services.length) return
      await starting?.catch(() => {})
      await Promise.all(services.map((s) => stop(s.name, 'trial').catch(() => {})))
      if (!logs.size) return
      await mkdir(o.logDir, { recursive: true })
      for (const [name, text] of logs) {
        await writeFile(join(o.logDir, `${name}.log`), redactSecrets(text))
      }
    })()
    return tearing
  }
  return {
    urls,
    start(signal) {
      if (tearing) return Promise.reject(new Error('the trial is tearing its services down'))
      if (!services.length) return Promise.resolve()
      starting ??= (async () => {
        await createServiceNetwork(nonce, { labels, engine, signal })
        for (const svc of services) await startOne(svc, signal)
      })().catch((error: unknown) => {
        signal.throwIfAborted()
        if (error instanceof InfraError) throw error
        throw new InfraError(
          `Couldn't start the eval's services: ${error instanceof Error ? error.message : String(error)}`,
        )
      })
      return starting
    },
    async attach(box, signal) {
      if (!services.length) return
      await starting
      if (!onHost) {
        if (!box.joinServiceNetwork) {
          throw new InfraError(
            `services need a docker sandbox: ${services.map((s) => s.name).join(', ')} can't join this one`,
          )
        }
        await box.joinServiceNetwork(network).catch((error: unknown) => {
          throw new InfraError(
            `The sandbox couldn't join the services' network: ${error instanceof Error ? error.message : String(error)}`,
          )
        })
        for (const svc of services) {
          const host = serviceHost(svc.name)
          const r = await box.exec(reachScript(host, svc.port), { signal })
          if (r.exitCode !== 0) {
            throw new InfraError(
              `The sandbox can't reach service ${svc.name} at ${host}:${svc.port}${r.stderr.trim() ? `: ${clip(r.stderr.trim(), 200)}` : ''}`,
            )
          }
        }
      }
      for (const svc of services) {
        const container = serviceContainerName(nonce, svc.name)
        for (const command of svc.setup ?? []) {
          const at = performance.now()
          const r = await serviceExec(container, command, { engine, signal })
          signal.throwIfAborted()
          const shown = clip(redactSecrets(command), 80)
          if (r.exitCode !== 0) {
            const output = redactSecrets(`${r.stdout}${r.stderr}`).trim().split('\n').slice(-10)
            throw new InfraError(
              `Service ${svc.name}'s setup "${shown}" exited ${r.exitCode}${output[0] ? `:\n${output.join('\n')}` : ''}`,
            )
          }
          debugLog(
            'env',
            `service ${svc.name} setup $ ${shown} → exit 0 · ${formatDuration(performance.now() - at)}`,
          )
        }
      }
    },
    handle(name) {
      const handle = handles.get(name)
      if (!handle) throw new InfraError(`Service ${name} didn't start`)
      return handle
    },
    teardown,
    removeNetwork() {
      removing ??= (async () => {
        if (!services.length) return
        await teardown()
        await removeServices({ containers: [], network }, engine).catch(() => {})
      })()
      return removing
    },
    records: () =>
      [...records.values()].map((r) => ({ ...r, stoppedBy: stoppedBy.get(r.name) ?? 'trial' })),
  }
}

/**
 * `c.service(svc)`: the declared service's ready handle, starting the trial's sandbox first when
 * it hasn't started.
 */
export async function serviceFor(a: Trial, svc: Service): Promise<ServiceHandle> {
  const name = isObjectLike(svc) && typeof svc.name === 'string' ? svc.name : undefined
  if (name === undefined || (svc as { kind?: unknown }).kind !== 'service') {
    throw new UsageError(`c.service() takes a service from defineService (got ${got(svc)})`)
  }
  if (!a.spec.services.some((s) => s.name === name)) {
    throw new UsageError(
      `c.service("${name}"): the eval doesn't declare the service ${name}. Add it to services in defineEval or a group.`,
    )
  }
  await a.start(`c.service("${name}")`)
  if (!a.services) throw new InfraError(`Service ${name} didn't start`)
  return a.services.handle(name)
}

function imageSource(svc: Service): ServiceImageSource {
  if (svc.dockerfile !== undefined) {
    return {
      dockerfile: svc.dockerfile,
      ...(svc.context !== undefined && { context: svc.context }),
    }
  }
  return { image: svc.image }
}

function serviceEnv(svc: Service): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [name, value] of Object.entries(svc.env ?? {})) {
    if (!isSecret(value)) {
      env[name] = value
      continue
    }
    const from = value.from ?? name
    const real = heldSecret(from)?.value ?? process.env[from]
    if (!real) {
      if (value.optional) continue
      throw new InfraError(
        `Secret ${from === name ? name : `${name} (from ${from})`} for service ${svc.name} isn't set. Set it in the environment or .env.local.`,
      )
    }
    registerSecret(real)
    env[name] = real
  }
  return env
}

function serviceFiles(svc: Service): Record<string, string | Uint8Array> {
  const files: Record<string, string | Uint8Array> = {}
  for (const [path, value] of Object.entries(svc.files ?? {})) {
    if (typeof value === 'string') {
      files[path] = value
      continue
    }
    if (!existsSync(value.path)) {
      throw new InfraError(`${value.path} for service ${svc.name}'s ${path} doesn't exist.`)
    }
    files[path] = readFileSync(value.path)
  }
  return files
}

async function commandReady(
  container: string,
  command: string,
  timeoutMs: number,
  engine: Engine | undefined,
  signal: AbortSignal,
): Promise<ServiceWait> {
  const deadline = Date.now() + timeoutMs
  while (!signal.aborted) {
    const r = await serviceExec(container, command, { engine, signal }).catch(() => null)
    if (r?.exitCode === 0) return { ready: true }
    const exitCode = await serviceExited(container, { engine })
    if (exitCode !== null) return { ready: false, exitCode }
    if (Date.now() >= deadline) break
    await new Promise((resolve) => setTimeout(resolve, 500))
  }
  return { ready: false, exitCode: null }
}

/** Retries a TCP connect from the sandbox for about 5s, with bash's `/dev/tcp` or else Node's `net`. */
export const reachScript = (host: string, port: number): string => {
  const bash = shellQuote(`exec 3<>/dev/tcp/${host}/${port}`)
  const node = shellQuote(
    `const s = require('net').connect(${port}, '${host}'); s.setTimeout(2000, () => process.exit(1)); s.on('connect', () => process.exit(0)); s.on('error', () => process.exit(1))`,
  )
  return [
    `if ! command -v bash >/dev/null 2>&1 && ! command -v node >/dev/null 2>&1; then echo "the sandbox has neither bash nor node to check a TCP connection with" >&2; exit 1; fi`,
    `probe() { if command -v bash >/dev/null 2>&1 && timeout 2 bash -c ${bash} 2>/dev/null; then return 0; fi; command -v node >/dev/null 2>&1 && node -e ${node} 2>/dev/null; }`,
    `for i in 1 2 3 4 5 6 7 8 9 10; do probe && exit 0; sleep 0.5; done; echo "no TCP connection" >&2; exit 1`,
  ].join('\n')
}
