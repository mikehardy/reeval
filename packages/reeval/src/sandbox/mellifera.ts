// Mellifera pool grants: reserve through the HTTP client, reach the guest over SSH on the bastion
// `connectUrl`, and renew the holder from the trial worker's debug context.
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { trialDebug } from '../debug/trial.ts'
import type { Check } from '../doctor.ts'
import { UsageError } from '../errors.ts'
import { redactSecrets, registerSecret } from '../redact.ts'
import { hostEnv } from '../secrets-file.ts'
import type { MelliferaSandboxDescriptor } from '../types.ts'
import type { SandboxOptions } from './index.ts'
import type { DoctorContext } from './kinds.ts'
import type { OpenPool } from './machine-service.ts'
import {
  MELLIFERA_DEFAULT_SERVICE_MAX_CONCURRENT,
  MELLIFERA_POOL_ROLES,
  melliferaCodeMessage,
  melliferaErrorMessage,
} from './mellifera-errors.ts'
import {
  fetchForCaFile,
  openMelliferaSession,
  resolveMelliferaKeyMaterial,
} from './mellifera-host.ts'
import {
  adoptClaim,
  connect,
  extend,
  fromKey,
  MelliferaRequestError,
  type Renewed,
  release,
  reserve,
  resumeHolderHeartbeat,
  stopHolderHeartbeat,
} from './mellifera-sdk/index.ts'
import { decodeKeyEnvelope, looksLikeKeyEnvelope } from './mellifera-sdk/key-envelope.ts'
import { pinnedFetch, resolvePinnedCa } from './mellifera-sdk/pinned-tls.ts'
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
      let reservation: Awaited<ReturnType<typeof reserve>>
      try {
        reservation = await reserve(client, {
          kinds: [sandbox.size],
          ...(sandbox.requires ? { requires: sandbox.requires } : {}),
          ttlMs: ttlSeconds * 1000 + TTL_MARGIN_S * 1000,
          requesterKeyFingerprint: fingerprint,
          heartbeat: false,
          signal,
        })
      } catch (error) {
        if (signal.aborted) throw signal.reason
        throw new InfraError(melliferaErrorMessage(error, { origin: baseUrl, doing: 'reserve' }), {
          transient:
            error instanceof MelliferaRequestError &&
            (error.code === 'limit-exceeded' ||
              error.code === 'bastion-unavailable' ||
              error.code === 'admission-deadline'),
        })
      }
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
          // that id so trials bind to mellifera-cli releases. Daytona sets secretUser because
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

type TrustProbe = {
  federationId?: string
  principal?: { id?: string; role?: string }
  bastion?: { knownHosts: string } | null
  error?: string
  message?: string
}

/**
 * Online doctor probe: GET /v1/trust (auth + role), then POST /v1/pool/waits with `ttlMs: 0` so the
 * core rejects before enqueueing. That proves the wait API, role, and kind without placing a grant.
 */
export async function probeMelliferaAccount(
  sandbox: MelliferaSandboxDescriptor,
  online: boolean,
  env: NodeJS.ProcessEnv = hostEnv(),
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<Array<Pick<Check, 'status' | 'summary' | 'fix'>>> {
  const keyName = sandbox.apiKey.from
  const keyRaw = env[keyName]
  if (!keyRaw) {
    return [
      {
        status: 'fail',
        summary: `mellifera() needs a Mellifera bearer key in ${keyName}, which isn't set`,
        fix: `set ${keyName} to an mlf1 service envelope in your environment`,
      },
    ]
  }
  if (/\s/.test(keyRaw)) {
    return [
      {
        status: 'fail',
        summary: `${keyName} has whitespace or a line break in it; set it to the key alone`,
        fix: `set ${keyName} again as one line`,
      },
    ]
  }
  if (looksLikeKeyEnvelope(keyRaw)) {
    try {
      decodeKeyEnvelope(keyRaw)
    } catch (error) {
      return [
        {
          status: 'fail',
          summary: melliferaErrorMessage(error),
          fix: `set ${keyName} to a valid mlf1 service envelope`,
        },
      ]
    }
  }
  let material: ReturnType<typeof resolveMelliferaKeyMaterial>
  try {
    material = resolveMelliferaKeyMaterial(keyRaw, env[sandbox.baseUrl.from])
  } catch (error) {
    return [
      {
        status: 'fail',
        summary: redactSecrets((error as Error).message),
        fix: looksLikeKeyEnvelope(keyRaw)
          ? `set ${keyName} to a valid mlf1 service envelope`
          : `set ${keyName} and ${sandbox.baseUrl.from}`,
      },
    ]
  }
  if (!online) {
    return [
      {
        status: 'ok',
        summary: material.envelope
          ? `${keyName} looks like an mlf1 envelope (--online asks Mellifera whether it takes the key)`
          : `${keyName} and ${sandbox.baseUrl.from} are set (--online asks Mellifera whether it takes the key)`,
      },
    ]
  }

  let sessionFetch = fetchImpl
  try {
    if (material.pins.length > 0) {
      const pinned = await resolvePinnedCa(material.baseUrl, material.pins)
      sessionFetch = pinnedFetch(pinned.caPem, pinned.servername)
    }
  } catch (error) {
    return [
      {
        status: 'fail',
        summary: melliferaErrorMessage(error, {
          origin: material.baseUrl,
          doing: 'verify the key envelope TLS pin',
        }),
        fix: `check that ${keyName} is for ${material.baseUrl}`,
      },
    ]
  }

  const trustUrl = `${material.baseUrl.replace(/\/$/, '')}/v1/trust`
  let trustRes: Response
  try {
    trustRes = await sessionFetch(trustUrl, {
      method: 'GET',
      headers: { authorization: `Bearer ${material.bearer}` },
      signal: AbortSignal.timeout(10_000),
    })
  } catch (error) {
    return [
      {
        status: 'fail',
        summary: melliferaErrorMessage(error, {
          origin: material.baseUrl,
          doing: 'GET /v1/trust',
        }),
        fix: `check that ${material.baseUrl} is reachable and ${keyName} is a valid service key`,
      },
    ]
  }
  let trustBody: TrustProbe | null = null
  try {
    trustBody = (await trustRes.json()) as TrustProbe
  } catch {
    trustBody = null
  }
  if (trustRes.status === 401 || trustRes.status === 403) {
    const code = trustBody?.error ?? ''
    return [
      {
        status: 'fail',
        summary:
          code === 'role-denied' || code.includes('forbidden')
            ? melliferaCodeMessage('role-denied', { origin: material.baseUrl })
            : `Mellifera at ${material.baseUrl} rejected ${keyName} (HTTP ${trustRes.status})`,
        fix: `set a valid Mellifera service key in ${keyName}`,
      },
    ]
  }
  if (!trustRes.ok) {
    const code = typeof trustBody?.error === 'string' ? trustBody.error : undefined
    const detail = typeof trustBody?.message === 'string' ? trustBody.message : undefined
    return [
      {
        status: 'fail',
        summary: code
          ? melliferaCodeMessage(code, { origin: material.baseUrl, detail })
          : `Mellifera at ${material.baseUrl} answered HTTP ${trustRes.status} for /v1/trust`,
        fix:
          code === 'unavailable' && detail && /needs? a global/i.test(detail)
            ? `point ${keyName} (or ${sandbox.baseUrl.from}) at the global core that serves the global wait API`
            : `check ${keyName} and that ${material.baseUrl} is the global core`,
      },
    ]
  }
  const role = trustBody?.principal?.role
  if (!role) {
    return [
      {
        status: 'fail',
        summary: `Mellifera at ${material.baseUrl} sent no principal role on /v1/trust`,
        fix: `check that ${keyName} is a Mellifera service key`,
      },
    ]
  }
  if (!MELLIFERA_POOL_ROLES.has(role)) {
    return [
      {
        status: 'fail',
        summary: melliferaCodeMessage('role-denied', { origin: material.baseUrl }),
        fix: 'ask for a Mellifera service key (the global-only wait API)',
      },
    ]
  }
  if (role !== 'service') {
    return [
      {
        status: 'fail',
        summary: `Mellifera authenticated ${keyName} as role ${role}; reeval needs a service key for the global wait API`,
        fix: 'ask for a Mellifera service key',
      },
    ]
  }
  if (trustBody?.bastion === null || trustBody?.bastion === undefined) {
    return [
      {
        status: 'warn',
        summary: `Mellifera at ${material.baseUrl} authenticated the service key, but sent no bastion host keys`,
        fix: 'ask your Mellifera operator, or set MELLIFERA_KNOWN_HOSTS to a known-hosts file',
      },
    ]
  }

  // ttlMs: 0 fails validation after role and kinds, so nothing is queued and no grant is placed.
  let maxConcurrentGrants: number | undefined
  const waitUrl = `${material.baseUrl.replace(/\/$/, '')}/v1/pool/waits`
  let waitRes: Response
  try {
    waitRes = await sessionFetch(waitUrl, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${material.bearer}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        kinds: [sandbox.size],
        ...(sandbox.requires ? { requires: sandbox.requires } : {}),
        ttlMs: 0,
        requesterKeyFingerprint: 'SHA256:reeval-doctor-probe',
      }),
      signal: AbortSignal.timeout(10_000),
    })
  } catch (error) {
    return [
      {
        status: 'fail',
        summary: melliferaErrorMessage(error, {
          origin: material.baseUrl,
          doing: 'probe the pool wait API',
        }),
        fix: `check that ${material.baseUrl} is reachable`,
      },
    ]
  }
  let waitBody: Record<string, unknown> = {}
  try {
    waitBody = (await waitRes.json()) as Record<string, unknown>
  } catch {
    waitBody = {}
  }
  const waitCode = typeof waitBody.error === 'string' ? waitBody.error : undefined
  const waitMessage = typeof waitBody.message === 'string' ? waitBody.message : ''
  if (waitRes.ok) {
    // A placing response means the non-enqueue assumption broke; cancel best-effort then fail.
    const waitId = typeof waitBody.waitId === 'string' ? waitBody.waitId : undefined
    if (waitId) {
      await sessionFetch(`${waitUrl}/${encodeURIComponent(waitId)}`, {
        method: 'DELETE',
        headers: { authorization: `Bearer ${material.bearer}` },
        signal: AbortSignal.timeout(10_000),
      }).catch(() => {})
    }
    return [
      {
        status: 'fail',
        summary: `Mellifera at ${material.baseUrl} placed a wait for the doctor probe; the probe must not place a grant`,
        fix: 'report this: doctor should POST ttlMs: 0 and get a validation refusal before enqueue',
      },
    ]
  } else if (waitRes.status === 400 && /ttlMs/i.test(waitMessage)) {
    // Role and kind reached the wait API; nothing was queued.
  } else if (waitCode === 'limit-exceeded') {
    // Defensive: capacity checks sit after ttlMs validation, so a zero ttl should not reach here.
    maxConcurrentGrants =
      typeof waitBody.maxConcurrentGrants === 'number' &&
      Number.isFinite(waitBody.maxConcurrentGrants)
        ? waitBody.maxConcurrentGrants
        : undefined
    return [
      {
        status: 'warn',
        summary: melliferaCodeMessage('limit-exceeded', {
          maxConcurrentGrants,
          origin: material.baseUrl,
        }),
        fix: 'wait for a grant to free, or ask for a higher concurrent grant cap',
      },
    ]
  } else if (
    (waitCode === 'invalid-request' || waitRes.status === 400) &&
    /kind/i.test(waitMessage)
  ) {
    return [
      {
        status: 'fail',
        summary: `Mellifera at ${material.baseUrl} does not know kind '${sandbox.size}'`,
        fix: `set mellifera({ kind }) to a kind this core offers`,
      },
    ]
  } else if (waitCode === 'role-denied') {
    return [
      {
        status: 'fail',
        summary: melliferaCodeMessage('role-denied', { origin: material.baseUrl }),
        fix: 'ask for a Mellifera service key',
      },
    ]
  } else if (waitCode === 'bastion-unavailable' || waitCode === 'requester-key-required') {
    return [
      {
        status: 'fail',
        summary: melliferaCodeMessage(waitCode, { origin: material.baseUrl }),
      },
    ]
  } else {
    return [
      {
        status: 'fail',
        summary: waitCode
          ? melliferaCodeMessage(waitCode, {
              origin: material.baseUrl,
              detail: waitMessage || undefined,
            })
          : `Mellifera at ${material.baseUrl} answered HTTP ${waitRes.status} for the wait API`,
        fix: `check ${keyName} against ${material.baseUrl}`,
      },
    ]
  }

  // No live grant: report the minted service default, not a core-reported live cap.
  const cap = role === 'service' ? MELLIFERA_DEFAULT_SERVICE_MAX_CONCURRENT : undefined
  const capText =
    typeof cap === 'number' ? `, minted service default concurrent grant cap ${cap}` : ''
  return [
    {
      status: 'ok',
      summary: `Mellifera at ${material.baseUrl} accepts ${keyName} as role ${role}${capText}; kind '${sandbox.size}' is usable on the wait API`,
    },
  ]
}

export const melliferaDoctor = async (
  sandboxes: readonly MelliferaSandboxDescriptor[],
  ctx: DoctorContext,
): Promise<Check[]> => {
  const accounts = new Map<string, MelliferaSandboxDescriptor>()
  for (const sandbox of sandboxes) {
    accounts.set(
      `${sandbox.apiKey.from}\0${sandbox.baseUrl.from}\0${sandbox.size}\0${JSON.stringify(sandbox.requires ?? null)}`,
      sandbox,
    )
  }
  if (!accounts.size) return []
  const missing = await ctx.deps.missingSshTool()
  const checks: Check[] = [
    missing
      ? {
          id: 'ssh',
          status: 'fail',
          summary: `mellifera() runs every command over SSH, and there's no ${missing} on PATH`,
          fix: 'install an OpenSSH client (openssh-client on Debian and Ubuntu)',
        }
      : { id: 'ssh', status: 'ok', summary: 'an OpenSSH client for mellifera()' },
  ]
  for (const sandbox of accounts.values()) {
    try {
      const found = await ctx.deps.melliferaAccount(sandbox, ctx.root, ctx.online)
      for (const row of found) {
        checks.push({
          id: 'mellifera',
          status: row.status,
          summary: redactSecrets(row.summary),
          ...(row.fix ? { fix: row.fix } : {}),
        })
      }
    } catch (error) {
      checks.push({
        id: 'mellifera',
        status: 'fail',
        summary: redactSecrets((error as Error).message),
      })
    }
  }
  return checks
}
