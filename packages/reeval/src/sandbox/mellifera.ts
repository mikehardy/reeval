// Mellifera pool grants: reserve through the HTTP client, reach the guest over SSH on the bastion
// `connectUrl`, and renew the holder from the trial worker's debug context.
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { trialDebug } from '../debug/trial.ts'
import type { Check } from '../doctor.ts'
import { UsageError } from '../errors.ts'
import { registerSecret } from '../redact.ts'
import { hostEnv } from '../secrets-file.ts'
import type { MelliferaSandboxDescriptor } from '../types.ts'
import type { SandboxOptions } from './index.ts'
import type { DoctorContext } from './kinds.ts'
import type { OpenPool } from './machine-service.ts'
import { fetchForCaFile, openMelliferaSession } from './mellifera-host.ts'
import {
  adoptClaim,
  connect,
  extend,
  fromKey,
  type Renewed,
  release,
  reserve,
  resumeHolderHeartbeat,
  stopHolderHeartbeat,
} from './mellifera-sdk/index.ts'
import { looksLikeKeyEnvelope } from './mellifera-sdk/key-envelope.ts'
import type { PoolProvider } from './pool.ts'
import { PrepareError } from './provider.ts'
import { createPooledSshSandbox, type PooledSshMachine, TTL_MARGIN_S } from './ssh-pool.ts'
import { InfraError, type NetworkSandbox } from './types.ts'

export const melliferaPlatform = (sandbox: Pick<MelliferaSandboxDescriptor, 'size'>) =>
  sandbox.size === 'macos-self-hosted' ? ('darwin' as const) : ('linux' as const)

export type MelliferaMachine = PooledSshMachine & {
  grantId: string
  holderTtlMs: number
  guestOs: 'linux' | 'darwin'
  /** Paths and secrets the worker needs to adopt the grant and renew it. */
  claim: {
    grantId: string
    connectUrl: string | null
    holderTtlMs: number
    apiKey: string
    baseUrl: string
    /** Cached CA PEM for pinned renews when the key was an mlf1 envelope. */
    caFile: string | null
  }
}

/** Grants the run still holds, by run id, so `cleanupRun` can release ones never destroyed. */
const runGrants = new Map<string, Set<string>>()

const rememberGrant = (runId: string, grantId: string) => {
  let held = runGrants.get(runId)
  if (!held) {
    held = new Set()
    runGrants.set(runId, held)
  }
  held.add(grantId)
}

const forgetGrant = (runId: string, grantId: string) => {
  const held = runGrants.get(runId)
  if (!held) return
  held.delete(grantId)
  if (!held.size) runGrants.delete(runId)
}

/** Grant ids this process still tracks for `runId` (tests and `cleanupRun`). */
export const liveRunGrants = (runId: string): string[] => [...(runGrants.get(runId) ?? [])]

const renewLine = (renewed: Renewed) =>
  `mellifera grant ${renewed.grantId} renewed until ${renewed.renewBy || renewed.renewedAt}`

export function melliferaConfigProblem(
  sandbox: Pick<MelliferaSandboxDescriptor, 'apiKey' | 'baseUrl'>,
): string | null {
  const key = sandbox.apiKey.from
  const url = sandbox.baseUrl.from
  const env = hostEnv()
  if (!env[key]) return `mellifera() needs a Mellifera bearer key in ${key}, which isn't set`
  if (/\s/.test(env[key] ?? '')) {
    return `${key} has whitespace or a line break in it; set it to the key alone`
  }
  const raw = env[key] ?? ''
  if (looksLikeKeyEnvelope(raw)) {
    if (env[url] !== undefined && /\s/.test(env[url] ?? '')) {
      return `${url} has whitespace or a line break in it; set it to the origin alone`
    }
    return null
  }
  if (!env[url]) return `mellifera() needs the Mellifera core origin in ${url}, which isn't set`
  if (/\s/.test(env[url] ?? '')) {
    return `${url} has whitespace or a line break in it; set it to the origin alone`
  }
  return null
}

/** OpenSSH `SHA256:<base64>` of the public key blob, as the bastion compares the grant's requester. */
async function requesterFingerprint(keyFile: string): Promise<string> {
  const pubFile = keyFile.endsWith('.pub') ? keyFile : `${keyFile}.pub`
  const parts = (await readFile(pubFile, 'utf8')).trim().split(/\s+/)
  const blob = parts.length >= 2 && /^(ssh|ecdsa|sk)-/.test(parts[0] ?? '') ? parts[1] : ''
  if (!blob || !/^[A-Za-z0-9+/]+=*$/.test(blob)) {
    throw new InfraError(`Couldn't read a public key from ${pubFile}`)
  }
  const raw = Buffer.from(blob, 'base64')
  if (raw.length === 0) throw new InfraError(`Couldn't read a public key from ${pubFile}`)
  return `SHA256:${createHash('sha256').update(raw).digest('base64').replace(/=+$/, '')}`
}

function parseConnectUrl(connectUrl: string): { user: string; host: string; port: number } {
  const url = new URL(connectUrl)
  if (url.protocol !== 'ssh:') throw new InfraError(`connectUrl is not ssh: (${connectUrl})`)
  return {
    user: decodeURIComponent(url.username),
    host: url.hostname,
    port: url.port ? Number(url.port) : 22,
  }
}

async function clientFor(sandbox: MelliferaSandboxDescriptor) {
  const problem = melliferaConfigProblem(sandbox)
  if (problem)
    throw new PrepareError({
      class: 'config',
      stage: 'mellifera',
      ref: null,
      cause: null,
      log: null,
      usage: true,
      message: `${problem}.`,
    })
  try {
    const session = await openMelliferaSession(sandbox)
    registerSecret(session.bearer)
    if (looksLikeKeyEnvelope(hostEnv()[sandbox.apiKey.from] ?? '')) {
      registerSecret(hostEnv()[sandbox.apiKey.from] ?? '')
    }
    return {
      client: fromKey(session.bearer, { baseUrl: session.baseUrl, fetch: session.fetch }),
      key: session.bearer,
      baseUrl: session.baseUrl,
      caFile: session.caFile,
    }
  } catch (error) {
    if (error instanceof UsageError) {
      throw new PrepareError({
        class: 'config',
        stage: 'mellifera',
        ref: null,
        cause: null,
        log: null,
        usage: true,
        message: error.message.endsWith('.') ? error.message : `${error.message}.`,
      })
    }
    throw error
  }
}

/** One machine per trial up to `maxConcurrent`; uncapped when that option is unset. */
export function melliferaPoolMachines(
  sandbox: Pick<MelliferaSandboxDescriptor, 'maxConcurrent' | 'trialsPerMachine'>,
): number {
  const k = sandbox.trialsPerMachine ?? 1
  return sandbox.maxConcurrent ? Math.ceil(sandbox.maxConcurrent / k) : 1_000
}

export const openMelliferaPool: OpenPool<MelliferaSandboxDescriptor> = async (sandbox, o) => {
  const { client, key, baseUrl, caFile } = await clientFor(sandbox)
  const fingerprint = await requesterFingerprint(sandbox.requesterKey.path)
  const provider: PoolProvider<MelliferaMachine> = {
    helper: 'mellifera()',
    rateLimited: () => null,
    async keepAlive(id, ttlSeconds) {
      await extend(client, id, { ttlMs: ttlSeconds * 1000 })
    },
    async remove(id) {
      forgetGrant(o.runId, id)
      await release(client, id).catch(() => {})
    },
    async start(signal, ttlSeconds) {
      const reservation = await reserve(client, {
        kinds: [sandbox.size],
        ttlMs: ttlSeconds * 1000 + TTL_MARGIN_S * 1000,
        requesterKeyFingerprint: fingerprint,
        heartbeat: false,
        signal,
      })
      const drop = async () => {
        forgetGrant(o.runId, reservation.grantId)
        await release(client, reservation.grantId).catch(() => {})
      }
      if (signal.aborted) {
        await drop()
        throw signal.reason
      }
      const { connectUrl } = connect(client, reservation.grantId)
      if (!connectUrl) {
        await drop()
        throw new InfraError(`Mellifera grant ${reservation.grantId} has no connectUrl yet`)
      }
      let route: { user: string; host: string; port: number }
      try {
        route = parseConnectUrl(connectUrl)
      } catch (error) {
        await drop()
        throw error
      }
      rememberGrant(o.runId, reservation.grantId)
      return {
        id: reservation.grantId,
        info: {
          id: reservation.grantId,
          name: reservation.grantId,
          size: sandbox.size,
          host: route.host,
          port: route.port,
          user: route.user,
          identityFile: sandbox.requesterKey.path,
          knownHostsFile: sandbox.knownHosts.path,
          route: `${route.host}:${route.port}`,
          // Do not set secretUser: the bastion SSH user is the grant id, and history must keep
          // that id so attempts bind to mellifera-cli releases. Daytona sets secretUser because
          // its SSH user is a token; here the API key is already registered above.
          grantId: reservation.grantId,
          holderTtlMs: reservation.holderTtlMs,
          guestOs: melliferaPlatform(sandbox),
          claim: {
            grantId: reservation.grantId,
            connectUrl,
            holderTtlMs: reservation.holderTtlMs,
            apiKey: key,
            baseUrl,
            caFile,
          },
        },
      }
    },
  }
  const trials = sandbox.trialsPerMachine ?? 1
  // Not on the public descriptor; conformance and internal callers may set it on the object.
  const reuse = Boolean((sandbox as { reuse?: boolean }).reuse)
  return {
    provider,
    options: {
      limits: {
        machines: melliferaPoolMachines(sandbox),
        startsPerHour: null,
        starts: null,
        startsPerMinute: null,
      },
      trialsPerMachine: trials,
      reuse,
    },
  }
}

export async function createMelliferaSandbox(
  descriptor: MelliferaSandboxDescriptor,
  options: SandboxOptions,
): Promise<NetworkSandbox> {
  const guestOs = melliferaPlatform(descriptor)
  const darwin = guestOs === 'darwin'
  let workerClient: ReturnType<typeof fromKey> | undefined
  let heldGrant: string | undefined
  return createPooledSshSandbox(descriptor, options, {
    helper: 'mellifera()',
    sandbox: 'mellifera',
    size: descriptor.size,
    description: (info) => `mellifera grant ${info.id} (${info.size})`,
    guestOs,
    darwin,
    onLeased(info) {
      const machine = info as MelliferaMachine
      heldGrant = machine.claim.grantId
      const pinned = fetchForCaFile(machine.claim.caFile)
      workerClient = fromKey(machine.claim.apiKey, {
        baseUrl: machine.claim.baseUrl,
        ...(pinned ? { fetch: pinned } : {}),
        onRenew: (renewed) => trialDebug()?.log('container', renewLine(renewed)),
      })
      adoptClaim(workerClient, {
        grantId: machine.claim.grantId,
        connectUrl: machine.claim.connectUrl,
        holderTtlMs: machine.claim.holderTtlMs,
      })
      resumeHolderHeartbeat(workerClient, machine.claim.grantId)
    },
    onReleased() {
      const client = workerClient
      const grantId = heldGrant
      workerClient = undefined
      heldGrant = undefined
      if (client && grantId) stopHolderHeartbeat(client, grantId)
    },
  })
}

/** Releases every grant this process still tracks for `runId` under each sandbox's credentials. */
export async function removeRunGrants(
  runId: string,
  sandboxes: readonly MelliferaSandboxDescriptor[],
): Promise<void> {
  const ids = [...(runGrants.get(runId) ?? [])]
  if (!ids.length) return
  const seen = new Set<string>()
  let attempted = false
  for (const sandbox of sandboxes) {
    const key = `${sandbox.apiKey.from}\0${sandbox.baseUrl.from}`
    if (seen.has(key) || melliferaConfigProblem(sandbox)) continue
    seen.add(key)
    const { client } = await clientFor(sandbox)
    attempted = true
    await Promise.all(ids.map((grantId) => release(client, grantId).catch(() => {})))
  }
  if (attempted) for (const grantId of ids) forgetGrant(runId, grantId)
}

export const checkMellifera = async (
  sandbox: MelliferaSandboxDescriptor,
  _root: string,
): Promise<void> => {
  await clientFor(sandbox)
}

export const melliferaDoctor = async (
  sandboxes: readonly MelliferaSandboxDescriptor[],
  ctx: DoctorContext,
): Promise<Check[]> => {
  const checks: Check[] = []
  const seen = new Set<string>()
  for (const sandbox of sandboxes) {
    const key = `${sandbox.apiKey.from}\0${sandbox.baseUrl.from}`
    if (seen.has(key)) continue
    seen.add(key)
    const problem = melliferaConfigProblem(sandbox)
    const keyRaw = hostEnv()[sandbox.apiKey.from] ?? ''
    const envelope = Boolean(keyRaw && looksLikeKeyEnvelope(keyRaw))
    checks.push(
      problem
        ? {
            id: 'mellifera',
            status: 'fail',
            summary: problem,
            fix: envelope
              ? `set ${sandbox.apiKey.from} to an mlf1 envelope in ${ctx.envFile}`
              : `set ${sandbox.apiKey.from} and ${sandbox.baseUrl.from} in ${ctx.envFile}`,
          }
        : {
            id: 'mellifera',
            status: 'ok',
            summary: envelope
              ? `Mellifera takes the mlf1 key in ${sandbox.apiKey.from} (core origin from the envelope when ${sandbox.baseUrl.from} is unset)`
              : `Mellifera takes the key in ${sandbox.apiKey.from} and the core in ${sandbox.baseUrl.from}`,
          },
    )
  }
  return checks
}
