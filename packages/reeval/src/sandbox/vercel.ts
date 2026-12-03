// Vercel Sandbox provider: 1:1 Firecracker microVMs (default `trialsPerMachine: 1`) and pooled
// Docker-in-sandbox VMs (`trialsPerMachine > 1`). Loads `@vercel/sandbox` only via dynamic
// import(), authenticates via `VERCEL_TOKEN` + `VERCEL_TEAM_ID` (+ optional `VERCEL_PROJECT_ID`,
// auto-creating `reeval-sandbox`) or local CLI/OIDC fallback, and tunnels the egress gateway over
// an authenticated exposed-port WebSocket (`ports: [18081]`).
import { createHash, randomBytes } from 'node:crypto'
import {
  DEFAULT_IMAGE,
  docker,
  dockerCapacity,
  type RemoteEngine,
  SANDBOX_HOME,
  SANDBOX_ROOT,
  SANDBOX_STATE,
  toWsUrl,
  WS_SECRET_ENV,
  WS_TUNNEL_PORT,
  wsExecBridgeScript,
} from '@reeval/sandbox-docker'
import { trialDebug } from '../debug/trial.ts'
import type { Check } from '../doctor.ts'
import { egressLabel, isDirect, setupEgress } from '../egress.ts'
import { UsageError } from '../errors.ts'
import { badCharacterAt, redactSecrets, registerSecret } from '../redact.ts'
import { hostEnv } from '../secrets-file.ts'
import type { Agent, SandboxBase, TrialImage, VercelSandboxDescriptor } from '../types.ts'
import { containerSandbox } from './docker.ts'
import { harnessBake } from './harness-install.ts'
import type { SandboxOptions } from './index.ts'
import type { DoctorContext } from './kinds.ts'
import { imageOnMachine } from './machine-image.ts'
import { leaseMachine, type OpenPool } from './machine-service.ts'
import { optionalPeer } from './optional-peer.ts'
import { lostLine, type PoolProvider } from './pool.ts'
import { type BuiltPlugin, targetHarness } from './prepare.ts'
import { type PrepareContext, type PreparedHandle, PrepareError } from './provider.ts'
import { machineRecipeOf } from './recipe.ts'
import { TTL_MARGIN_S } from './ssh-pool.ts'
import { startSandbox } from './start.ts'
import { InfraError, type NetworkSandbox, RunStopped } from './types.ts'
import {
  type VercelCredentials,
  type VercelNetworkPolicy,
  type VercelSandboxInstance,
  type VercelSdk,
  vercelRemoteEngine,
  vercelRootTransport,
  vercelSession,
} from './vercel-session.ts'
import { slotLimits } from './vm-container.ts'

/** Minimum Node.js version required by `@vercel/sandbox` (`engines.node`). */
export const MIN_VERCEL_NODE: readonly [number, number] = [22, 19]

const VERCEL_API_BASE = 'https://api.vercel.com'

const routeUrl = (instance: VercelSandboxInstance, port: number): string =>
  instance.routes?.find((r) => r.port === port)?.url ?? instance.domain(port)
const DEFAULT_PROJECT_NAME = 'reeval-sandbox'
const SNAPSHOT_REVISION = 'v1'
const DEFAULT_VCPUS_ONE_TO_ONE = 2
const DEFAULT_VCPUS_POOLED = 4
const RETRY_BASE_MS = 200
const RETRY_MAX_MS = 5_000
const RETRY_ATTEMPTS = 4
const SETUP_TRIES = 3

/** Checks whether `version` (e.g. `process.versions.node`) is older than Node 22.19. */
export function isNodeTooOldForVercel(version: string = process.versions.node): boolean {
  const match = /^v?(\d+)\.(\d+)/.exec(version)
  if (!match) return false
  const major = Number(match[1])
  const minor = Number(match[2])
  return major < MIN_VERCEL_NODE[0] || (major === MIN_VERCEL_NODE[0] && minor < MIN_VERCEL_NODE[1])
}

function assertVercelNodeVersion(version: string = process.versions.node): void {
  if (isNodeTooOldForVercel(version)) {
    throw new UsageError(
      `vercel() needs Node >= ${MIN_VERCEL_NODE[0]}.${MIN_VERCEL_NODE[1]} for @vercel/sandbox (running ${version}).`,
    )
  }
}

const loadVercelSdk = optionalPeer<VercelSdk>('@vercel/sandbox', {
  stage: 'vercel',
  message: "vercel() needs the Vercel Sandbox SDK: install it with 'npm i @vercel/sandbox'",
})

let customFetch: typeof fetch | undefined

/** Test hook: injects a custom `fetch` implementation passed via `@vercel/sandbox`'s `fetch` option. */
export function setVercelFetch(fn: typeof fetch | undefined): void {
  customFetch = fn
}

const projectCache = new Map<string, string>()
const projectInFlight = new Map<string, Promise<string>>()

/** Clears cached auto-created project IDs (for tests). */
export function clearVercelCaches(): void {
  projectCache.clear()
  projectInFlight.clear()
}

/** What a Vercel pool hands each leased trial over IPC (plain JSON). */
export type PooledVercelMachine = {
  id: string
  name: string
  region?: string
  vcpus: number
  size: string
  pooled: boolean
  /** Present in pooled Docker-in-sandbox mode (`trialsPerMachine > 1`). */
  wsUrl?: string
  wsSecret?: string
  imageRef?: string
}

/** Labels/tags stamped on every Vercel Sandbox created by a run so `cleanupRun` finds only its own. */
export const vercelRunTags = (
  sandbox: Pick<VercelSandboxDescriptor, 'prefix'>,
  runId: string,
): Record<string, string> => ({
  'reeval-prefix': sandbox.prefix,
  'reeval-run': runId,
})

/** Name prefix for a run's Vercel Sandboxes. */
export const vercelRunPrefix = (
  sandbox: Pick<VercelSandboxDescriptor, 'prefix'>,
  runId: string,
): string => {
  const short = createHash('sha256').update(runId).digest('hex').slice(0, 8)
  return `${sandbox.prefix}-${short}-`
}

const statusOf = (error: unknown): number | undefined => {
  if (!error || typeof error !== 'object') return undefined
  const e = error as {
    status?: unknown
    statusCode?: unknown
    response?: { status?: unknown }
    cause?: unknown
  }
  const direct = e.status ?? e.statusCode ?? e.response?.status
  if (typeof direct === 'number') return direct
  return e.cause ? statusOf(e.cause) : undefined
}

const retryAfterMsOf = (error: unknown): number | undefined => {
  if (!error || typeof error !== 'object') return undefined
  const e = error as {
    retryAfter?: unknown
    response?: { headers?: { get?(name: string): string | null } }
  }
  if (typeof e.retryAfter === 'number' && Number.isFinite(e.retryAfter)) return e.retryAfter
  const raw = e.response?.headers?.get?.('retry-after')
  if (!raw) return undefined
  const seconds = Number(raw)
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000
  const dateMs = Date.parse(raw)
  return Number.isFinite(dateMs) ? Math.max(0, dateMs - Date.now()) : undefined
}

const messageOf = (error: unknown): string => {
  if (error instanceof Error) return error.message
  return String(error)
}

const isTransientVercelError = (error: unknown): boolean => {
  const status = statusOf(error)
  if (status === 429 || (status !== undefined && status >= 500)) return true
  const msg = messageOf(error).toLowerCase()
  return (
    msg.includes('rate limit') ||
    msg.includes('too many requests') ||
    msg.includes('fetch failed') ||
    msg.includes('econnreset') ||
    msg.includes('etimedout') ||
    msg.includes('temporarily unavailable')
  )
}

const isCapacityError = (error: unknown): boolean => {
  const status = statusOf(error)
  const msg = messageOf(error).toLowerCase()
  if (status === 503) return true
  return (
    msg.includes('capacity') ||
    msg.includes('region unavailable') ||
    msg.includes('no available') ||
    msg.includes('insufficient capacity') ||
    msg.includes('out of capacity')
  )
}

async function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal?.reason)
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/** Retries transient Vercel API failures (429 / 5xx / network) with exponential backoff + jitter. */
export async function withVercelRetry<T>(
  fn: () => Promise<T>,
  signal?: AbortSignal,
  opts: { attempts?: number; baseMs?: number; maxMs?: number } = {},
): Promise<T> {
  const attempts = opts.attempts ?? RETRY_ATTEMPTS
  const baseMs = opts.baseMs ?? RETRY_BASE_MS
  const maxMs = opts.maxMs ?? RETRY_MAX_MS
  let lastError: unknown
  for (let i = 0; i < attempts; i++) {
    signal?.throwIfAborted()
    try {
      return await fn()
    } catch (error) {
      lastError = error
      if (signal?.aborted) throw signal.reason
      if (i + 1 >= attempts || !isTransientVercelError(error)) throw error
      const headerDelay = retryAfterMsOf(error)
      const backoff = Math.min(maxMs, baseMs * 2 ** i)
      const jitter = Math.floor(Math.random() * Math.min(100, backoff))
      const waitMs = headerDelay !== undefined ? Math.min(maxMs, headerDelay) : backoff + jitter
      await sleep(waitMs, signal)
    }
  }
  throw lastError
}

/**
 * Ensures the default `reeval-sandbox` project exists under `teamId`, creating it on 404 and
 * caching its project ID for the lifetime of the process.
 */
async function ensureSandboxProject(
  token: string,
  teamId: string,
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
): Promise<string> {
  const cacheKey = `${teamId}:${createHash('sha256').update(token).digest('hex').slice(0, 8)}`
  const cached = projectCache.get(cacheKey)
  if (cached) return cached

  const pending = projectInFlight.get(cacheKey)
  if (pending) return pending

  const headers = {
    authorization: `Bearer ${token}`,
    'content-type': 'application/json',
  }
  const qs = `teamId=${encodeURIComponent(teamId)}`

  const lookup = async (): Promise<string | null> => {
    const getRes = await fetchImpl(
      `${VERCEL_API_BASE}/v2/projects/${encodeURIComponent(DEFAULT_PROJECT_NAME)}?${qs}`,
      { method: 'GET', headers, signal },
    )
    if (getRes.ok) {
      const data = (await getRes.json()) as { id?: string }
      if (!data.id)
        throw new InfraError(`Vercel returned project ${DEFAULT_PROJECT_NAME} without an id`)
      return data.id
    }
    if (getRes.status === 401 || getRes.status === 403) {
      throw new UsageError(`Vercel refused the API token (HTTP ${getRes.status}).`)
    }
    if (getRes.status === 404) return null
    const err = new Error(`Vercel project lookup failed (HTTP ${getRes.status})`) as Error & {
      status?: number
    }
    err.status = getRes.status
    throw err
  }

  const work = withVercelRetry(async () => {
    const existing = await lookup()
    if (existing) return existing
    const createRes = await fetchImpl(`${VERCEL_API_BASE}/v11/projects?${qs}`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ name: DEFAULT_PROJECT_NAME }),
      signal,
    })
    if (createRes.status === 401 || createRes.status === 403) {
      throw new UsageError(
        `Vercel refused to create project ${DEFAULT_PROJECT_NAME} (HTTP ${createRes.status}).`,
      )
    }
    if (createRes.status === 409) {
      // Another worker or process created the default project concurrently: re-fetch its id.
      const raced = await lookup()
      if (raced) return raced
    }
    if (!createRes.ok) {
      const err = new Error(
        `Vercel project creation failed (HTTP ${createRes.status})`,
      ) as Error & {
        status?: number
      }
      err.status = createRes.status
      throw err
    }
    const created = (await createRes.json()) as { id?: string }
    if (!created.id) throw new InfraError(`Vercel created ${DEFAULT_PROJECT_NAME} without an id`)
    return created.id
  }, signal)
    .then((id) => {
      projectCache.set(cacheKey, id)
      return id
    })
    .finally(() => {
      projectInFlight.delete(cacheKey)
    })

  projectInFlight.set(cacheKey, work)
  return work
}

function checkCredentialChars(name: string, value: string): void {
  const pos = badCharacterAt(value)
  if (pos > 0) {
    throw new UsageError(
      `${name} has whitespace or a control character at character ${pos} (pasted from a wrapped line?); set it to the value alone.`,
    )
  }
}

/**
 * Resolves `@vercel/sandbox` credentials for `sandbox`:
 * - Explicit `token` (`createVercel({ token: secret.fromEnv(...) })`): requires that env var + teamId.
 * - Default with `VERCEL_TOKEN` set: token + `VERCEL_TEAM_ID` (+ `VERCEL_PROJECT_ID` or auto-created `reeval-sandbox`).
 * - Default with `VERCEL_TOKEN` unset: delegates to `@vercel/sandbox`'s local CLI / OIDC auth.
 */
export async function resolveVercelAuth(
  sandbox: Pick<VercelSandboxDescriptor, 'token' | 'teamId' | 'projectId'>,
  env: NodeJS.ProcessEnv = hostEnv(),
  signal?: AbortSignal,
  options?: { offline?: boolean },
): Promise<{ credentials: VercelCredentials; mode: 'token' | 'oidc-or-cli'; tokenVar: string }> {
  const tokenVar = sandbox.token?.from ?? 'VERCEL_TOKEN'
  const rawToken = env[tokenVar]
  const rawTeamId = sandbox.teamId ?? env.VERCEL_TEAM_ID
  const rawProjectId = sandbox.projectId ?? env.VERCEL_PROJECT_ID
  const fetchImpl = customFetch ?? globalThis.fetch

  if (rawToken !== undefined && rawToken.length > 0) checkCredentialChars(tokenVar, rawToken)
  if (rawTeamId !== undefined && rawTeamId.length > 0) {
    checkCredentialChars(sandbox.teamId ? 'createVercel({ teamId })' : 'VERCEL_TEAM_ID', rawTeamId)
  }
  if (rawProjectId !== undefined && rawProjectId.length > 0) {
    checkCredentialChars(
      sandbox.projectId ? 'createVercel({ projectId })' : 'VERCEL_PROJECT_ID',
      rawProjectId,
    )
  }

  const token = rawToken || undefined
  const teamId = rawTeamId || undefined
  const explicitProjectId = rawProjectId || undefined

  if (sandbox.token && !token) {
    throw new UsageError(`vercel() needs a Vercel API token in ${tokenVar}, which isn't set.`)
  }

  if (token) {
    registerSecret(token)
    if (!teamId) {
      throw new UsageError(
        `vercel() needs VERCEL_TEAM_ID (or createVercel({ teamId })) when authenticating with ${tokenVar}.`,
      )
    }
    const projectId =
      explicitProjectId ??
      (options?.offline ? undefined : await ensureSandboxProject(token, teamId, fetchImpl, signal))
    return {
      mode: 'token',
      tokenVar,
      credentials: {
        token,
        teamId,
        ...(projectId && { projectId }),
        ...(customFetch && { fetch: customFetch }),
      },
    }
  }

  // Zero-config local fallback: let @vercel/sandbox resolve VERCEL_OIDC_TOKEN or Vercel CLI auth.
  if (env.VERCEL_OIDC_TOKEN) registerSecret(env.VERCEL_OIDC_TOKEN)
  return {
    mode: 'oidc-or-cli',
    tokenVar,
    credentials: {
      ...(teamId && { teamId }),
      ...(explicitProjectId && { projectId: explicitProjectId }),
      ...(customFetch && { fetch: customFetch }),
    },
  }
}

/**
 * Boots a Vercel Sandbox trying `[region, ...failoverRegions]` in order when a region hits a
 * capacity failure.
 */
async function createSandboxWithFailover(
  sdk: VercelSdk,
  creds: VercelCredentials,
  params: {
    name?: string
    tags?: Record<string, string>
    timeout: number
    ports: number[]
    vcpus: number
    networkPolicy: VercelNetworkPolicy
    image?: string
    source?: { type: 'snapshot'; snapshotId: string }
  },
  regions: readonly (string | undefined)[],
  signal?: AbortSignal,
): Promise<{ instance: VercelSandboxInstance; region: string | undefined }> {
  const list = regions.length ? regions : [undefined]
  let lastError: unknown
  for (let i = 0; i < list.length; i++) {
    const region = list[i]
    try {
      const instance = await withVercelRetry(
        () =>
          sdk.Sandbox.create({
            ...creds,
            ...(params.name && { name: params.name }),
            ...(params.tags && { tags: params.tags }),
            persistent: false,
            ...(region && { region }),
            timeout: params.timeout,
            ports: params.ports,
            resources: { vcpus: params.vcpus },
            networkPolicy: params.networkPolicy,
            ...(params.image && { image: params.image }),
            ...(params.source && { source: params.source }),
            signal,
          }),
        signal,
      )
      return { instance, region: instance.region ?? region }
    } catch (error) {
      lastError = error
      if (signal?.aborted) throw signal.reason
      if (i + 1 < list.length && isCapacityError(error)) continue
      throw error
    }
  }
  throw lastError
}

const candidateRegions = (
  sandbox: Pick<VercelSandboxDescriptor, 'region' | 'failoverRegions'>,
): Array<string | undefined> => {
  const out: Array<string | undefined> = []
  if (sandbox.region) out.push(sandbox.region)
  for (const r of sandbox.failoverRegions ?? []) {
    if (!out.includes(r)) out.push(r)
  }
  return out.length ? out : [undefined]
}

/**
 * Prepares the 1:1 microVM: creates the workspace, root-only state dir, and skeleton copy of
 * `/home/reeval`. Leaves `createUser('reeval')`'s `0770 reeval:<defaultGroup>` ownership and
 * permissions intact so `asUser('reeval')` file operations keep working on real Vercel sandboxes.
 */
const BOOTSTRAP_ONE_TO_ONE = [
  `mkdir -p ${SANDBOX_ROOT} ${SANDBOX_STATE} /reeval/skel`,
  `chown reeval:reeval ${SANDBOX_ROOT} 2>/dev/null || chown reeval ${SANDBOX_ROOT}`,
  `chmod 700 ${SANDBOX_STATE}`,
  'rm -rf /reeval/skel/home-reeval && cp -a /home/reeval /reeval/skel/home-reeval',
].join(' && ')

/**
 * Resets a reused 1:1 VM between trials: atomically kills every process owned by `reeval`
 * (stopping fork-bombing PID-hoppers in a single kernel `kill(-1, SIGKILL)`), cleans temp/crash/
 * shm files and SysV IPC owned by `reeval`, wipes the workspace and state dir, and restores
 * `/home/reeval` with its original `createUser` group and `0770` permissions.
 */
const RESET_ONE_TO_ONE = [
  'uid=$(id -u reeval) && gid=$(id -g reeval)',
  // Repeat kill -1 a few times to guarantee no race with a last-moment fork before teardown.
  'for _ in 1 2 3; do setpriv --reuid="$uid" --regid="$gid" --init-groups -- /bin/sh -c "kill -KILL -1" 2>/dev/null || true; done',
  'find /tmp /var/tmp /var/crash /dev/shm -mindepth 1 -user reeval -exec rm -rf {} + 2>/dev/null || true',
  'for t in shm:m sem:s msg:q; do',
  '  for id in $(awk -v id="$uid" \'NR == 1 { for (i = 1; i <= NF; i++) if ($i == "uid") c = i; next } $c == id { print $2 }\' /proc/sysvipc/${t%:*} 2>/dev/null); do',
  '    setpriv --reuid="$uid" --regid="$gid" --init-groups -- ipcrm -${t#*:} "$id" 2>/dev/null || ipcrm -${t#*:} "$id" 2>/dev/null || true',
  '  done',
  'done',
  `rm -rf ${SANDBOX_ROOT} ${SANDBOX_STATE} /home/reeval`,
  `mkdir -p ${SANDBOX_ROOT} && mkdir -p -m 700 ${SANDBOX_STATE}`,
  'cp -a /reeval/skel/home-reeval /home/reeval',
  `chown "$uid:$gid" ${SANDBOX_ROOT}`,
].join('\n')

/** Waits until the local WS exec bridge listens on `127.0.0.1:<port>` (up to 5s). */
const waitWsBridgeScript = (port: number) =>
  `/* reeval-ws-probe */const net=require('node:net');const end=Date.now()+5000;(function probe(){const s=net.connect(${port},'127.0.0.1',()=>{s.destroy();process.exit(0)});s.on('error',()=>{s.destroy();if(Date.now()>=end)process.exit(1);setTimeout(probe,50)})})()`

/** Prepares cgroup v2 delegation and starts `dockerd` inside a pooled Vercel VM. */
const START_DOCKERD_SCRIPT = [
  'set -e',
  'if docker info >/dev/null 2>&1; then exit 0; fi',
  'if ! command -v dockerd >/dev/null 2>&1; then',
  '  export DEBIAN_FRONTEND=noninteractive',
  '  apt-get update -qq && apt-get install -y -qq docker.io >/dev/null',
  'fi',
  // Cgroup v2 delegation prep so nested containers get clean controllers when running inside Firecracker.
  'if [ -f /sys/fs/cgroup/cgroup.controllers ] && [ -w /sys/fs/cgroup/cgroup.subtree_control ]; then',
  '  mkdir -p /sys/fs/cgroup/init 2>/dev/null || true',
  '  while read -r pid; do echo "$pid" > /sys/fs/cgroup/init/cgroup.procs 2>/dev/null || true; done < /sys/fs/cgroup/cgroup.procs 2>/dev/null || true',
  '  for ctrl in $(cat /sys/fs/cgroup/cgroup.controllers 2>/dev/null); do',
  '    echo "+$ctrl" > /sys/fs/cgroup/cgroup.subtree_control 2>/dev/null || true',
  '  done',
  'fi',
  'if ! docker info >/dev/null 2>&1; then',
  '  nohup dockerd >/var/log/reeval-dockerd.log 2>&1 </dev/null &',
  '  i=0; while [ "$i" -lt 60 ]; do',
  '    docker info >/dev/null 2>&1 && break',
  '    i=$((i + 1)); sleep 0.5',
  '  done',
  '  docker info >/dev/null 2>&1 || { tail -n 30 /var/log/reeval-dockerd.log >&2; exit 1; }',
  'fi',
].join('\n')

const STOP_DOCKERD_SCRIPT = [
  'if [ -f /var/run/docker.pid ]; then',
  '  kill "$(cat /var/run/docker.pid)" 2>/dev/null || true',
  '  for _ in $(seq 1 30); do',
  '    [ ! -f /var/run/docker.pid ] && break',
  '    sleep 0.2',
  '  done',
  'fi',
  'sync || true',
].join('\n')

/** Content key for a pooled Docker-in-sandbox VM snapshot, scoped by region and recipe. */
function pooledSnapshotName(
  sandbox: VercelSandboxDescriptor,
  region: string | undefined,
  imageRef: string,
): string {
  const hash = createHash('sha256')
    .update(
      JSON.stringify([
        SNAPSHOT_REVISION,
        region ?? 'default',
        imageRef,
        sandbox.from ?? null,
        sandbox.dockerfile ?? null,
        sandbox.install ?? null,
      ]),
    )
    .digest('hex')
    .slice(0, 12)
  return `${sandbox.prefix}-dind-${hash}`
}

async function ensurePooledSnapshot(
  sdk: VercelSdk,
  creds: VercelCredentials,
  sandbox: VercelSandboxDescriptor,
  imageRef: string,
  signal?: AbortSignal,
): Promise<{ snapshotId: string; snapshotName: string; region?: string; built: boolean }> {
  const regions = candidateRegions(sandbox)
  const targetRegion = regions[0]
  const name = pooledSnapshotName(sandbox, targetRegion, imageRef)

  const listed = await withVercelRetry(
    () => sdk.Snapshot.list({ ...creds, name, limit: 10, signal }),
    signal,
  ).catch(() => null)
  const allowedRegions = new Set(regions.filter((r): r is string => Boolean(r)))
  const hit = listed?.snapshots.find(
    (s) =>
      s.status === 'created' &&
      (allowedRegions.size === 0 ||
        !s.region ||
        allowedRegions.has(s.region) ||
        s.regions?.some((r) => allowedRegions.has(r))),
  )
  if (hit) {
    const hitRegion =
      hit.region ??
      hit.regions?.find((r) => allowedRegions.size === 0 || allowedRegions.has(r)) ??
      hit.regions?.[0] ??
      targetRegion
    return {
      snapshotId: hit.id,
      snapshotName: name,
      region: hitRegion,
      built: false,
    }
  }

  // Cold build: boot builder VM named `name` so `Snapshot.list({ name })` finds its snapshot later.
  const vcpus = sandbox.vcpus ?? DEFAULT_VCPUS_POOLED
  const { instance: builder, region } = await createSandboxWithFailover(
    sdk,
    creds,
    {
      name,
      tags: { 'reeval-prefix': sandbox.prefix, 'reeval-builder': '1' },
      timeout: 15 * 60_000,
      ports: [WS_TUNNEL_PORT],
      vcpus,
      networkPolicy: 'allow-all',
    },
    regions,
    signal,
  )
  try {
    const started = await builder.runCommand({
      cmd: 'sh',
      args: ['-c', START_DOCKERD_SCRIPT],
      sudo: true,
      signal,
    })
    if (started.exitCode !== 0) {
      throw new InfraError(
        `Couldn't start Docker inside Vercel builder VM: ${(await started.stderr()).trim()}`,
      )
    }

    if (sandbox.image) {
      const inspect = await builder.runCommand({
        cmd: 'docker',
        args: ['image', 'inspect', sandbox.image],
        sudo: true,
        signal,
      })
      if (inspect.exitCode !== 0) {
        const pull = await builder.runCommand({
          cmd: 'docker',
          args: ['pull', sandbox.image],
          sudo: true,
          signal,
        })
        if (pull.exitCode !== 0) {
          throw new InfraError(
            `Couldn't pull ${sandbox.image} inside Vercel builder VM: ${(await pull.stderr()).trim()}`,
          )
        }
      }
    }

    await builder.runCommand({
      cmd: 'sh',
      args: ['-c', STOP_DOCKERD_SCRIPT],
      sudo: true,
      signal,
    })

    const snap = await withVercelRetry(() => builder.snapshot({ signal }), signal)
    return {
      snapshotId: snap.snapshotId,
      snapshotName: name,
      region,
      built: true,
    }
  } finally {
    await builder.stop({ blocking: false }).catch(() => {})
  }
}

/** Opens the run's Vercel Sandbox machine pool (used in both 1:1 and pooled Docker modes). */
export async function openVercelPool(
  sandbox: VercelSandboxDescriptor,
  o: Parameters<OpenPool<VercelSandboxDescriptor>>[1],
): ReturnType<OpenPool<VercelSandboxDescriptor>> {
  assertVercelNodeVersion()
  const sdk = await loadVercelSdk(o.root)
  const { credentials: creds } = await resolveVercelAuth(sandbox)
  const k = sandbox.trialsPerMachine ?? 1
  const pooled = k > 1
  const vcpus = sandbox.vcpus ?? (pooled ? DEFAULT_VCPUS_POOLED : DEFAULT_VCPUS_ONE_TO_ONE)
  const size = `${vcpus}vcpu`
  const regions = candidateRegions(sandbox)
  const tags = vercelRunTags(sandbox, o.runId)
  const prefix = vercelRunPrefix(sandbox, o.runId)
  const prepared = o.image as
    | { snapshotId?: string; imageRef?: string; region?: string }
    | undefined
  let seq = 0

  // Cache live handles in the pool owner process for keepAlive/remove without extra GETs.
  const live = new Map<string, VercelSandboxInstance>()

  const provider: PoolProvider<PooledVercelMachine> = {
    helper: 'vercel()',
    rateLimited(error) {
      if (statusOf(error) === 429) {
        return { retryAfterMs: retryAfterMsOf(error) ?? 2_000 }
      }
      return null
    },
    async keepAlive(id, ttlSeconds) {
      const inst = live.get(id)
      if (!inst) return
      await inst.extendTimeout(ttlSeconds * 1000)
    },
    async remove(id) {
      const inst = live.get(id)
      live.delete(id)
      if (inst) {
        await inst.stop({ blocking: false }).catch(() => {})
        return
      }
      const fetched = await sdk.Sandbox.get({ ...creds, name: id, resume: false }).catch(() => null)
      if (fetched) await fetched.stop({ blocking: false }).catch(() => {})
    },
    async start(signal, ttlSeconds) {
      const name = `${prefix}${++seq}`
      const timeoutMs = Math.max(ttlSeconds * 1000, 5 * 60_000)

      if (pooled) {
        const imageRef = prepared?.imageRef ?? sandbox.image ?? DEFAULT_IMAGE
        const snap = prepared?.snapshotId
          ? { snapshotId: prepared.snapshotId, region: prepared.region }
          : await ensurePooledSnapshot(sdk, creds, sandbox, imageRef, signal)
        const startRegions = snap.region ? [snap.region] : regions
        const { instance, region } = await createSandboxWithFailover(
          sdk,
          creds,
          {
            name,
            tags,
            timeout: timeoutMs,
            ports: [WS_TUNNEL_PORT],
            vcpus,
            networkPolicy: 'allow-all',
            source: { type: 'snapshot', snapshotId: snap.snapshotId },
          },
          startRegions,
          signal,
        )
        const id = instance.name
        live.set(id, instance)
        try {
          signal.throwIfAborted()
          const started = await instance.runCommand({
            cmd: 'sh',
            args: ['-c', START_DOCKERD_SCRIPT],
            sudo: true,
            signal,
          })
          if (started.exitCode !== 0) {
            throw new InfraError(
              `Couldn't start Docker in pooled Vercel VM ${id}: ${(await started.stderr()).trim()}`,
            )
          }
          const wsSecret = randomBytes(32).toString('hex')
          registerSecret(wsSecret)
          await instance.runCommand({
            cmd: 'node',
            args: ['-e', wsExecBridgeScript(WS_TUNNEL_PORT)],
            env: { [WS_SECRET_ENV]: wsSecret },
            sudo: true,
            detached: true,
            signal,
          })
          const ready = await instance.runCommand({
            cmd: 'node',
            args: ['-e', waitWsBridgeScript(WS_TUNNEL_PORT)],
            sudo: true,
            signal,
          })
          if (ready.exitCode !== 0) {
            throw new InfraError(
              `WebSocket exec bridge did not listen on port ${WS_TUNNEL_PORT} in Vercel VM ${id}`,
            )
          }
          const wsUrl = toWsUrl(routeUrl(instance, WS_TUNNEL_PORT))
          return {
            id,
            info: {
              id,
              name,
              ...(region && { region }),
              vcpus,
              size,
              pooled: true,
              wsUrl,
              wsSecret,
              imageRef,
            },
          }
        } catch (error) {
          live.delete(id)
          await instance.stop({ blocking: false }).catch(() => {})
          throw error
        }
      }

      // Mode A: 1:1 Firecracker microVM.
      const source = prepared?.snapshotId
        ? ({ type: 'snapshot', snapshotId: prepared.snapshotId } as const)
        : undefined
      const { instance, region } = await createSandboxWithFailover(
        sdk,
        creds,
        {
          name,
          tags,
          timeout: timeoutMs,
          ports: [WS_TUNNEL_PORT],
          vcpus,
          // Start locked down unless the trial switches to allow-all; avoids any direct egress window.
          networkPolicy: 'deny-all',
          ...(sandbox.image && !source && { image: sandbox.image }),
          ...(source && { source }),
        },
        regions,
        signal,
      )
      const id = instance.name
      live.set(id, instance)
      try {
        signal.throwIfAborted()
        await instance.createUser('reeval', { signal }).catch((err: unknown) => {
          if (err instanceof Error && err.name === 'SandboxUserAlreadyExistsError') return
          throw err
        })
        const prep = await instance.runCommand({
          cmd: 'sh',
          args: ['-c', BOOTSTRAP_ONE_TO_ONE],
          sudo: true,
          signal,
        })
        if (prep.exitCode !== 0) {
          throw new InfraError(
            `Couldn't initialize Vercel VM ${id}: ${(await prep.stderr()).trim()}`,
          )
        }
        return {
          id,
          info: {
            id,
            name,
            ...(region && { region }),
            vcpus,
            size,
            pooled: false,
          },
        }
      } catch (error) {
        live.delete(id)
        await instance.stop({ blocking: false }).catch(() => {})
        throw error
      }
    },
  }

  return {
    provider,
    options: {
      limits: {
        machines: sandbox.maxConcurrent ? Math.ceil(sandbox.maxConcurrent / k) : 20,
        startsPerMinute: null,
        startsPerHour: null,
      },
      ...(sandbox.maxConcurrent && { machines: Math.ceil(sandbox.maxConcurrent / k) }),
      trialsPerMachine: k,
      reuse: sandbox.reuse ?? false,
    },
  }
}

/** Creates one trial's sandbox on Vercel Sandbox (1:1 microVM or pooled Docker container). */
export async function createVercelSandbox(
  descriptor: VercelSandboxDescriptor,
  options: SandboxOptions,
): Promise<NetworkSandbox> {
  assertVercelNodeVersion()
  const sdk = await loadVercelSdk(process.cwd())
  const { credentials: creds } = await resolveVercelAuth(descriptor, hostEnv(), options.signal)
  const k = descriptor.trialsPerMachine ?? 1
  if (k > 1) return createPooledVercelContainer(sdk, creds, descriptor, options)
  return createOneToOneVercelSandbox(sdk, creds, descriptor, options)
}

async function createOneToOneVercelSandbox(
  sdk: VercelSdk,
  creds: VercelCredentials,
  descriptor: VercelSandboxDescriptor,
  options: SandboxOptions,
): Promise<NetworkSandbox> {
  const debug = trialDebug()
  const vcpus = descriptor.vcpus ?? DEFAULT_VCPUS_ONE_TO_ONE
  const size = `${vcpus}vcpu`
  const direct = isDirect(setupEgress(options.egress).policy)

  return startSandbox(options, {
    helper: 'vercel()',
    machine: { sandbox: 'vercel', size },
    hint: 'Ensure the sandbox image includes Node.js and allows exposed port 18081.',
    networkNote: `network policy ${egressLabel(options.egress) || 'proxy'} · ${direct ? 'allow-all (direct egress permitted)' : 'deny-all (egress gateway over authenticated WebSocket is the only way out)'}`,
    async boot() {
      for (let tries = 1; ; tries++) {
        const lease = await leaseMachine(
          {
            sandbox: descriptor,
            runId: options.runId,
            ...(options.trial !== undefined && { trial: options.trial }),
            root: process.cwd(),
            ttlSeconds: Math.ceil(options.timeoutMs / 1000) + TTL_MARGIN_S,
          },
          options.signal,
        ).catch((error: unknown) => {
          if (options.signal.aborted) throw options.signal.reason
          if (error instanceof InfraError || error instanceof RunStopped) throw error
          throw new InfraError(messageOf(error))
        })

        const info = lease.info as PooledVercelMachine
        debug?.log(
          'container',
          lease.start
            ? `created vercel sandbox ${info.id} (${info.name}, ${info.size}${info.region ? `, ${info.region}` : ''}) in ${lease.start.ms}ms`
            : `reused vercel sandbox ${info.id} (${info.name}, ${info.size}); trial ${lease.reused + 1}`,
        )
        for (const lost of lease.lost) debug?.log('container', lostLine(lost))

        let broken = false
        try {
          const instance = await withVercelRetry(
            () =>
              sdk.Sandbox.get({ ...creds, name: info.name, resume: false, signal: options.signal }),
            options.signal,
          )
          if (lease.reused) {
            const reset = await instance.runCommand({
              cmd: 'sh',
              args: ['-c', RESET_ONE_TO_ONE],
              sudo: true,
              signal: options.signal,
            })
            if (reset.exitCode !== 0) {
              throw new InfraError(
                `Couldn't reset reused Vercel VM ${info.id}: ${(await reset.stderr()).trim()}`,
              )
            }
          }
          await instance.updateNetworkPolicy(direct ? 'allow-all' : 'deny-all', {
            signal: options.signal,
          })

          const wsSecret = randomBytes(32).toString('hex')
          registerSecret(wsSecret)
          const wsUrl = toWsUrl(routeUrl(instance, WS_TUNNEL_PORT))
          const root = vercelRootTransport(instance)
          const description = `vercel sandbox ${info.id} (${info.size})`

          return {
            vm: { id: info.id, name: info.name, size: info.size },
            root,
            wsTunnel: {
              url: wsUrl,
              tunnelPort: WS_TUNNEL_PORT,
              secret: wsSecret,
            },
            stateDir: SANDBOX_STATE,
            failed() {
              broken = true
            },
            session({ gateway, noGateway, destroy }) {
              return vercelSession({
                sandbox: instance,
                id: info.id,
                description,
                defaultWorkingDirectory: SANDBOX_ROOT,
                home: SANDBOX_HOME,
                stateDir: SANDBOX_STATE,
                env: (extra) => ({
                  ...(gateway?.env ?? {}),
                  ...options.env,
                  ...extra,
                }),
                gateway,
                egress: gateway
                  ? { active: true }
                  : noGateway
                    ? { active: false, reason: noGateway }
                    : undefined,
                destroy,
              })
            },
            async destroy() {
              await lease.release(broken)
            },
          }
        } catch (error) {
          await lease.release(true)
          if (options.signal.aborted || !lease.reused || tries >= SETUP_TRIES) throw error
          debug?.log('container', `${info.id}: ${messageOf(error)}`)
        }
      }
    },
  })
}

async function createPooledVercelContainer(
  sdk: VercelSdk,
  creds: VercelCredentials,
  descriptor: VercelSandboxDescriptor,
  options: SandboxOptions,
): Promise<NetworkSandbox> {
  const debug = trialDebug()
  const vcpus = descriptor.vcpus ?? DEFAULT_VCPUS_POOLED
  const size = `${vcpus}vcpu`
  const imageRef = options.image ?? descriptor.image ?? DEFAULT_IMAGE
  const preparedImage =
    options.base?.provider === 'vercel'
      ? {
          snapshotId: options.base.snapshot,
          imageRef: options.base.image,
          ...(options.base.region && { region: options.base.region }),
        }
      : { imageRef }

  for (let tries = 1; ; tries++) {
    const lease = await leaseMachine(
      {
        sandbox: descriptor,
        image: preparedImage,
        runId: options.runId,
        ...(options.trial !== undefined && { trial: options.trial }),
        root: process.cwd(),
        ttlSeconds: Math.ceil(options.timeoutMs / 1000) + TTL_MARGIN_S,
      },
      options.signal,
    ).catch((error: unknown) => {
      if (options.signal.aborted) throw options.signal.reason
      if (error instanceof InfraError || error instanceof RunStopped) throw error
      throw new InfraError(messageOf(error))
    })

    const info = lease.info as PooledVercelMachine
    debug?.log(
      'container',
      lease.start
        ? `created pooled vercel sandbox ${info.id} (${info.name}, ${info.size}) in ${lease.start.ms}ms; slot ${lease.slot}`
        : `${lease.reused ? 'reused' : 'shared'} pooled vercel sandbox ${info.id} (${info.name}, ${info.size}); slot ${lease.slot}`,
    )
    for (const lost of lease.lost) debug?.log('container', lostLine(lost))

    let engine: RemoteEngine
    let ref = info.imageRef ?? imageRef
    let preparedImageMeta: TrialImage | undefined
    let preparedPlugins: BuiltPlugin[] | undefined
    try {
      const instance = await withVercelRetry(
        () => sdk.Sandbox.get({ ...creds, name: info.name, resume: false, signal: options.signal }),
        options.signal,
      )
      if (!info.wsUrl || !info.wsSecret) {
        throw new InfraError(`Pooled Vercel VM ${info.id} is missing its WebSocket exec bridge`)
      }
      engine = vercelRemoteEngine(
        instance,
        info.wsUrl,
        info.wsSecret,
        `vercel sandbox ${info.id} (${info.size})`,
      )
      if (options.harness) {
        const { plugins, ...image } = await imageOnMachine(
          machineRecipeOf(descriptor),
          options.harness,
          options.pluginBuilds ?? [],
          { id: info.id, description: `vercel VM ${info.id}` },
          engine,
          options.signal,
        )
        ref = image.ref
        preparedImageMeta = image
        preparedPlugins = plugins
      } else {
        const inspect = await docker(['image', 'inspect', '--format', '{{.Id}}', ref], {
          engine,
          signal: options.signal,
        })
        if (inspect.exitCode !== 0) {
          const pull = await docker(['pull', ref], { engine, signal: options.signal })
          if (pull.exitCode !== 0) {
            throw new InfraError(
              `Pooled Vercel VM ${info.id} has no image ${ref}: ${pull.stderr.trim()}`,
            )
          }
        }
      }
    } catch (error) {
      const config = error instanceof PrepareError && error.failure.class === 'config'
      await lease.release(!config)
      if (config || options.signal.aborted || !lease.reused || tries >= SETUP_TRIES) throw error
      debug?.log('container', `${info.id} slot ${lease.slot}: ${messageOf(error)}`)
      continue
    }

    let box: NetworkSandbox
    try {
      const capacity = await dockerCapacity(engine)
      const slots = descriptor.trialsPerMachine ?? 1
      const limits = slotLimits(
        capacity && {
          memoryBytes: Math.floor(capacity.memoryBytes / slots),
          cpus: Math.round((capacity.cpus / slots) * 100) / 100,
        },
        {},
        (line) => debug?.log('container', `${info.id}: the trial's ${line}`),
      )
      box = await containerSandbox(options, {
        image: ref,
        engine,
        fn: 'vercel',
        limits,
        machine: {
          sandbox: 'vercel',
          size: info.size || size,
          id: info.id,
          name: info.name,
        },
        machineSpan: lease.span,
      })
    } catch (error) {
      await lease.release(true)
      throw error
    }

    const destroy = box.destroy
    let destroyed: Promise<void> | undefined
    return {
      ...box,
      ...(preparedImageMeta && { image: preparedImageMeta }),
      ...(preparedPlugins?.length && { builtPlugins: preparedPlugins }),
      destroy: () => {
        destroyed ??= (async () => {
          await destroy()
          await lease.release(false)
        })()
        return destroyed
      },
    }
  }
}

/** Stops every Vercel Sandbox created for `runId` under each descriptor's prefix & account. */
export async function removeRunSandboxes(
  runId: string,
  sandboxes: readonly VercelSandboxDescriptor[],
): Promise<void> {
  if (!sandboxes.length) return
  if (isNodeTooOldForVercel()) return
  const sdk = await loadVercelSdk(process.cwd()).catch(() => null)
  if (!sdk) return

  const seen = new Set<string>()
  for (const sandbox of sandboxes) {
    const scope = JSON.stringify([
      sandbox.token?.from ?? 'VERCEL_TOKEN',
      sandbox.teamId ?? '',
      sandbox.projectId ?? '',
      sandbox.prefix,
    ])
    if (seen.has(scope)) continue
    seen.add(scope)

    const deadline = AbortSignal.timeout(15_000)
    const work = (async () => {
      const { credentials: creds } = await resolveVercelAuth(sandbox, hostEnv(), deadline)
      const namePrefix = vercelRunPrefix(sandbox, runId)
      const listed = await sdk.Sandbox.list({
        ...creds,
        namePrefix,
        tags: { 'reeval-run': runId },
        limit: 100,
        signal: deadline,
      })
      const active = listed.sandboxes.filter((s) => s.status !== 'stopped' && s.status !== 'failed')
      await Promise.all(
        active.map(async (s) => {
          const inst = await sdk.Sandbox.get({
            ...creds,
            name: s.name,
            resume: false,
            signal: deadline,
          }).catch(() => null)
          if (inst) await inst.stop({ blocking: false, signal: deadline }).catch(() => {})
        }),
      )
    })().catch(() => {})
    await Promise.race([
      work,
      new Promise<void>((resolve) => deadline.addEventListener('abort', () => resolve())),
    ])
  }
}

/** Capacity estimate for the scheduler when `maxConcurrent` is configured. */
export async function vercelCapacity(
  sandbox: VercelSandboxDescriptor,
): Promise<{ machines: number; trials: number } | null> {
  if (!sandbox.maxConcurrent) return null
  const k = sandbox.trialsPerMachine ?? 1
  return { machines: Math.ceil(sandbox.maxConcurrent / k), trials: sandbox.maxConcurrent }
}

/** Preflight check: verifies Node version, SDK load, credentials, and reachability. */
export async function checkVercel(
  sandbox: VercelSandboxDescriptor,
  projectRoot: string,
  online = true,
  signal?: AbortSignal,
): Promise<void> {
  assertVercelNodeVersion()
  const sdk = await loadVercelSdk(projectRoot)
  const { credentials: creds, tokenVar } = await resolveVercelAuth(sandbox, hostEnv(), signal, {
    offline: !online,
  })
  if (!online) return
  try {
    await withVercelRetry(
      () =>
        sdk.Sandbox.list({
          ...creds,
          namePrefix: `${sandbox.prefix}-preflight-`,
          limit: 1,
          signal,
        }),
      signal,
    )
  } catch (error) {
    const code = statusOf(error)
    if (code === 401 || code === 403) {
      throw new UsageError(`Vercel refused the credentials (${tokenVar}): ${messageOf(error)}`)
    }
    throw new PrepareError({
      class: isTransientVercelError(error) ? 'transient' : 'config',
      stage: 'vercel',
      ref: null,
      cause: null,
      log: null,
      message: `Couldn't reach Vercel Sandbox: ${messageOf(error)}`,
    })
  }
}

/** Preflight prepare: checks credentials and (for pooled mode) ensures the regional Docker VM snapshot. */
export async function prepareVercel(
  sandbox: VercelSandboxDescriptor,
  harness: Agent,
  ctx: PrepareContext,
): Promise<PreparedHandle> {
  await checkVercel(sandbox, ctx.root, true, ctx.signal)
  const k = sandbox.trialsPerMachine ?? 1
  if (k <= 1) return null
  const sdk = await loadVercelSdk(ctx.root)
  const { credentials: creds } = await resolveVercelAuth(sandbox, hostEnv(), ctx.signal)
  const imageRef = sandbox.image ?? DEFAULT_IMAGE
  const snap = await ensurePooledSnapshot(sdk, creds, sandbox, imageRef, ctx.signal)
  const bake = harnessBake(harness)?.label ?? targetHarness(harness)
  const base: SandboxBase = {
    provider: 'vercel',
    snapshot: snap.snapshotId,
    image: imageRef,
    ...(snap.region && { region: snap.region }),
    key: `${snap.snapshotName}:${bake}`,
    pinned: true,
    built: snap.built,
  }
  return { base, region: snap.region }
}

/** `reeval doctor`: checks Node >= 22.19, `@vercel/sandbox`, and each Vercel account's auth. */
export async function vercelDoctor(
  sandboxes: readonly VercelSandboxDescriptor[],
  ctx: DoctorContext,
): Promise<Check[]> {
  if (!sandboxes.length) return []
  const checks: Check[] = []
  if (isNodeTooOldForVercel(ctx.deps.nodeVersion)) {
    checks.push({
      id: 'vercel',
      status: 'fail',
      summary: `vercel() needs Node >= ${MIN_VERCEL_NODE[0]}.${MIN_VERCEL_NODE[1]} for @vercel/sandbox (running ${ctx.deps.nodeVersion})`,
      fix: `upgrade Node to ${MIN_VERCEL_NODE[0]}.${MIN_VERCEL_NODE[1]} or later`,
    })
    return checks
  }

  const accounts = new Map<string, VercelSandboxDescriptor>()
  for (const sandbox of sandboxes) {
    const key = JSON.stringify([
      sandbox.token?.from ?? 'VERCEL_TOKEN',
      sandbox.teamId ?? '',
      sandbox.projectId ?? '',
    ])
    accounts.set(key, sandbox)
  }

  for (const sandbox of accounts.values()) {
    const tokenVar = sandbox.token?.from ?? 'VERCEL_TOKEN'
    const hasToken = Boolean(ctx.deps.env[tokenVar])
    const hasTeam = Boolean(sandbox.teamId ?? ctx.deps.env.VERCEL_TEAM_ID)
    const hasOidc = Boolean(ctx.deps.env.VERCEL_OIDC_TOKEN)

    if (sandbox.token && !hasToken) {
      checks.push({
        id: 'vercel',
        status: 'fail',
        summary: `vercel() needs a Vercel API token in ${tokenVar}, which isn't set`,
        fix: `set ${tokenVar} in ${ctx.envFile}`,
      })
      continue
    }
    if (hasToken && !hasTeam) {
      checks.push({
        id: 'vercel',
        status: 'fail',
        summary: `vercel() has ${tokenVar} set, but VERCEL_TEAM_ID is missing`,
        fix: `set VERCEL_TEAM_ID in ${ctx.envFile} (or pass teamId to createVercel())`,
      })
      continue
    }

    try {
      await ctx.deps.vercelAccount(sandbox, ctx.root, ctx.online)
      const how = hasToken
        ? `${tokenVar} + ${sandbox.teamId ?? 'VERCEL_TEAM_ID'}`
        : hasOidc
          ? 'VERCEL_OIDC_TOKEN'
          : 'Vercel CLI / OIDC auth'
      checks.push({
        id: 'vercel',
        status: 'ok',
        summary: ctx.online
          ? `Vercel Sandbox accepts ${how}`
          : `@vercel/sandbox loads (${how}; --online verifies with Vercel)`,
      })
    } catch (error) {
      checks.push({
        id: 'vercel',
        status: 'fail',
        summary: redactSecrets(messageOf(error)),
      })
    }
  }
  return checks
}
