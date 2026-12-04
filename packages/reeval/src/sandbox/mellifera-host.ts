// Host-side Mellifera auth: envelope → origin/pins, trust → known_hosts cache, ed25519 requester key.
import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { mkdtemp, unlink, writeFile } from 'node:fs/promises'
import { hostname } from 'node:os'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { run } from '@reeval/sandbox-docker/process'
import { toPath } from '../environment.ts'
import { UsageError } from '../errors.ts'
import { cacheDir } from '../root.ts'
import { hostEnv } from '../secrets-file.ts'
import type { HostFile, MelliferaSandboxDescriptor } from '../types.ts'
import { melliferaCodeMessage, melliferaErrorMessage } from './mellifera-errors.ts'
import {
  type DecodedKeyEnvelope,
  decodeKeyEnvelope,
  KeyEnvelopeError,
  looksLikeKeyEnvelope,
} from './mellifera-sdk/key-envelope.ts'
import { pinnedFetch, resolvePinnedCa } from './mellifera-sdk/pinned-tls.ts'
import { newKey } from './ssh-pool.ts'

export const MELLIFERA_CACHE_KNOWN_HOSTS = 'bastion_known_hosts'
export const MELLIFERA_CACHE_REQUESTER_KEY = 'id_ed25519'
export const MELLIFERA_CACHE_CA = 'global-ca.pem'
/** Cache key when `mellifera()` builds auto host-file paths before the API key is set. */
export const MELLIFERA_DEFERRED_CACHE_KEY = 'deferred'

export type MelliferaKeyMaterial = {
  /** Bearer secret sent on API calls. */
  bearer: string
  /** Core origin. */
  baseUrl: string
  /** SPKI pins from an mlf1 envelope; empty for a raw bearer. */
  pins: string[]
  /** Federation id from the envelope, or a stable origin hash for a raw bearer. */
  cacheKey: string
  /** True when the API key was an mlf1 envelope. */
  envelope: boolean
}

/** `~/.cache/reeval/mellifera/<federationId-or-origin-hash>/`. Refuses a key that escapes the root. */
export function melliferaCacheDir(cacheKey: string): string {
  const root = resolve(join(cacheDir(), 'mellifera'))
  const dir = resolve(root, cacheKey)
  const rel = relative(root, dir)
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new UsageError(
      'mellifera() cache key escaped the mellifera cache root (check MELLIFERA_API_KEY)',
    )
  }
  return dir
}

function originCacheKey(baseUrl: string): string {
  return `origin-${createHash('sha256').update(baseUrl, 'utf8').digest('hex').slice(0, 16)}`
}

/**
 * Decode `MELLIFERA_API_KEY` (envelope or raw) and resolve the core origin.
 * Explicit `MELLIFERA_BASE_URL` wins over the envelope's `u`.
 */
export function resolveMelliferaKeyMaterial(
  apiKeyRaw: string,
  baseUrlEnv: string | undefined,
): MelliferaKeyMaterial {
  const explicitUrl = baseUrlEnv?.trim() || undefined
  if (looksLikeKeyEnvelope(apiKeyRaw)) {
    let decoded: DecodedKeyEnvelope
    try {
      decoded = decodeKeyEnvelope(apiKeyRaw)
    } catch (error) {
      if (error instanceof KeyEnvelopeError) {
        throw new UsageError(`mellifera() ${error.message}`)
      }
      throw error
    }
    const baseUrl = explicitUrl ?? decoded.payload.u
    return {
      bearer: decoded.secret,
      baseUrl,
      pins: [...decoded.payload.p],
      cacheKey: decoded.payload.f,
      envelope: true,
    }
  }
  if (!explicitUrl) {
    throw new UsageError(
      'mellifera() needs MELLIFERA_BASE_URL when MELLIFERA_API_KEY is not an mlf1 envelope',
    )
  }
  return {
    bearer: apiKeyRaw,
    baseUrl: explicitUrl,
    pins: [],
    cacheKey: originCacheKey(explicitUrl),
    envelope: false,
  }
}

/**
 * Host file from an explicit option, an env path (must exist), or the auto cache path for
 * `fileName`. Auto paths are path-only: directories are created when the session opens.
 */
export function resolveMelliferaHostFile(input: {
  option?: HostFile
  envName: string
  cacheKey: string
  fileName: string
  baseDir: string
}): HostFile {
  if (input.option) return input.option
  const path = hostEnv()[input.envName]?.trim()
  if (path) {
    const full = toPath(path, input.baseDir)
    if (!existsSync(full)) {
      throw new UsageError(`mellifera() needs ${input.envName} (${full}) to exist on the host`)
    }
    return { kind: 'file', path: full }
  }
  return { kind: 'file', path: join(melliferaCacheDir(input.cacheKey), input.fileName) }
}

/** True when `path` is under reeval's mellifera cache (auto-managed). */
export function isMelliferaCachePath(path: string): boolean {
  const root = join(cacheDir(), 'mellifera')
  return path === root || path.startsWith(`${root}/`) || path.startsWith(`${root}\\`)
}

/** True when `path` is the auto placeholder written before the API key was available. */
export function isMelliferaDeferredPath(path: string): boolean {
  const deferred = melliferaCacheDir(MELLIFERA_DEFERRED_CACHE_KEY)
  return path === deferred || path.startsWith(`${deferred}/`) || path.startsWith(`${deferred}\\`)
}

/**
 * Rewrite deferred auto host-file paths to the key's cache directory. Explicit option and env
 * paths stay as the descriptor already has them.
 */
export function materializeMelliferaHostFiles(
  sandbox: Pick<MelliferaSandboxDescriptor, 'knownHosts' | 'requesterKey'>,
  cacheKey: string,
): void {
  if (isMelliferaDeferredPath(sandbox.knownHosts.path)) {
    sandbox.knownHosts.path = join(melliferaCacheDir(cacheKey), MELLIFERA_CACHE_KNOWN_HOSTS)
  }
  if (isMelliferaDeferredPath(sandbox.requesterKey.path)) {
    sandbox.requesterKey.path = join(melliferaCacheDir(cacheKey), MELLIFERA_CACHE_REQUESTER_KEY)
  }
}

export type MelliferaSession = MelliferaKeyMaterial & {
  fetch: typeof fetch
  /** Written when pins required a CA; worker renews with the same trust. */
  caFile: string | null
}

type TrustBundle = {
  federationId?: string
  bastion: { knownHosts: string } | null
  ca?: { pem?: string; pins?: string[] }
}

/**
 * Build a session: bearer, origin, pinned fetch when the envelope has pins, materialize
 * deferred auto host-file paths, and ensure auto known-hosts / requester key files exist.
 */
export async function openMelliferaSession(
  sandbox: Pick<MelliferaSandboxDescriptor, 'apiKey' | 'baseUrl' | 'knownHosts' | 'requesterKey'>,
): Promise<MelliferaSession> {
  const env = hostEnv()
  const keyRaw = env[sandbox.apiKey.from]
  if (!keyRaw) {
    throw new UsageError(
      `mellifera() needs a Mellifera bearer key in ${sandbox.apiKey.from}, which isn't set`,
    )
  }
  if (/\s/.test(keyRaw)) {
    throw new UsageError(
      `${sandbox.apiKey.from} has whitespace or a line break in it; set it to the key alone`,
    )
  }
  const baseUrlEnv = env[sandbox.baseUrl.from]
  if (baseUrlEnv !== undefined && /\s/.test(baseUrlEnv)) {
    throw new UsageError(
      `${sandbox.baseUrl.from} has whitespace or a line break in it; set it to the origin alone`,
    )
  }
  const material = resolveMelliferaKeyMaterial(keyRaw, baseUrlEnv)
  materializeMelliferaHostFiles(sandbox, material.cacheKey)
  let fetchImpl: typeof fetch = globalThis.fetch
  let caFile: string | null = null
  if (material.pins.length > 0) {
    const pinned = await resolvePinnedCa(material.baseUrl, material.pins)
    const dir = melliferaCacheDir(material.cacheKey)
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    caFile = join(dir, MELLIFERA_CACHE_CA)
    writeFileSync(caFile, pinned.caPem, { mode: 0o600 })
    fetchImpl = pinnedFetch(pinned.caPem, pinned.servername)
  }
  await ensureMelliferaKnownHosts(sandbox.knownHosts.path, material, fetchImpl)
  await ensureMelliferaRequesterKey(sandbox.requesterKey.path)
  return { ...material, fetch: fetchImpl, caFile }
}

/** Worker renew path: rebuild pinned fetch from a CA file written at reserve time. */
export function fetchForCaFile(caFile: string | null | undefined): typeof fetch | undefined {
  if (!caFile || !existsSync(caFile)) return undefined
  const pem = readFileSync(caFile, 'utf8')
  if (!pem.trim()) return undefined
  return pinnedFetch(pem)
}

/**
 * When `knownHostsPath` is auto-managed and missing/empty, GET /v1/trust and write
 * `bastion.knownHosts`. Explicit env paths are left alone.
 */
export async function ensureMelliferaKnownHosts(
  knownHostsPath: string,
  material: Pick<MelliferaKeyMaterial, 'bearer' | 'baseUrl'>,
  fetchImpl: typeof fetch,
): Promise<void> {
  if (!isMelliferaCachePath(knownHostsPath)) return
  if (existsSync(knownHostsPath) && readFileSync(knownHostsPath, 'utf8').trim()) return

  const url = `${material.baseUrl.replace(/\/$/, '')}/v1/trust`
  let res: Response
  try {
    res = await fetchImpl(url, {
      method: 'GET',
      headers: { authorization: `Bearer ${material.bearer}` },
    })
  } catch (error) {
    throw new UsageError(
      `mellifera() ${melliferaErrorMessage(error, { origin: material.baseUrl, doing: 'GET /v1/trust' })}`,
    )
  }
  let body: TrustBundle | null = null
  try {
    body = (await res.json()) as TrustBundle
  } catch {
    body = null
  }
  if (!res.ok) {
    const code =
      body &&
      typeof body === 'object' &&
      'error' in body &&
      typeof (body as { error?: unknown }).error === 'string'
        ? (body as { error: string }).error
        : undefined
    throw new UsageError(
      code
        ? `mellifera() ${melliferaCodeMessage(code, { origin: material.baseUrl })}`
        : `mellifera() couldn't GET /v1/trust at ${material.baseUrl} (HTTP ${res.status})`,
    )
  }
  if (!body || typeof body !== 'object') {
    throw new UsageError(
      `mellifera() got no trust bundle from ${material.baseUrl}; check that MELLIFERA_API_KEY points at a Mellifera global core`,
    )
  }
  if (body.bastion === null || body.bastion === undefined) {
    throw new UsageError(
      `mellifera() at ${material.baseUrl} sent no bastion host keys; ask your Mellifera operator, or set MELLIFERA_KNOWN_HOSTS to a known-hosts file`,
    )
  }
  if (typeof body.bastion.knownHosts !== 'string' || !body.bastion.knownHosts.trim()) {
    throw new UsageError(
      `mellifera() at ${material.baseUrl} sent empty bastion host keys; ask your Mellifera operator, or set MELLIFERA_KNOWN_HOSTS to a known-hosts file`,
    )
  }
  mkdirSync(join(knownHostsPath, '..'), { recursive: true, mode: 0o700 })
  writeFileSync(knownHostsPath, body.bastion.knownHosts, { mode: 0o600 })
}

/** OpenSSH public line identity: key type and key material (comment ignored). */
function openSshPubIdentity(line: string): string {
  const parts = line.trim().split(/\s+/)
  if (parts.length < 2) return line.trim()
  return `${parts[0]} ${parts[1]}`
}

/**
 * True when `ssh-keygen -y -P '' -f private` yields the same type and material as the `.pub` file.
 * Only the private path is passed on the command line.
 */
async function melliferaRequesterKeyPairMatches(
  privatePath: string,
  pubPath: string,
): Promise<boolean> {
  const derived = await run('ssh-keygen', ['-y', '-P', '', '-f', privatePath])
  if (derived.exitCode !== 0) return false
  const onDisk = readFileSync(pubPath, 'utf8')
  return openSshPubIdentity(derived.stdout) === openSshPubIdentity(onDisk)
}

const REQUESTER_KEY_LOCK_POLL_MS = 25
/** Empty or invalid lock bodies are left alone this long so a concurrent create is not broken. */
const REQUESTER_KEY_LOCK_GRACE_MS = 250
/** Waiters give up after this; a lock this old is stale even if its pid still looks live. */
const REQUESTER_KEY_LOCK_WAIT_MS = 30_000

/** Test-only overrides for the requester-key lock wait and grace. */
export type MelliferaRequesterKeyLockOptions = {
  waitMs?: number
  graceMs?: number
}

type RequesterKeyLockOwner = { host: string; pid: number }

function requesterKeyLockBody(): string {
  return `${hostname()}\n${process.pid}\n`
}

/** Parse `hostname\\npid\\n`; empty, unparsable, or non-positive pid is null. */
function parseRequesterKeyLockOwner(text: string): RequesterKeyLockOwner | null {
  const trimmed = text.trim()
  if (!trimmed) return null
  const lines = trimmed.split(/\n/)
  if (lines.length < 2) return null
  const host = lines[0]?.trim() ?? ''
  const pid = Number(lines[1]?.trim())
  if (!host || !Number.isInteger(pid) || pid <= 0) return null
  return { host, pid }
}

/**
 * Remove a requester-key lock that is safe to break: empty/invalid past grace, dead local pid,
 * or older than the wait deadline (foreign host or pid reuse).
 */
function breakStaleRequesterKeyLock(
  lockPath: string,
  opts: { graceMs: number; waitMs: number; now: number },
): void {
  let ageMs: number
  try {
    ageMs = opts.now - statSync(lockPath).mtimeMs
  } catch {
    return
  }
  let text: string
  try {
    text = readFileSync(lockPath, 'utf8')
  } catch {
    return
  }
  const owner = parseRequesterKeyLockOwner(text)
  if (!owner) {
    if (ageMs < opts.graceMs) return
  } else if (ageMs < opts.waitMs) {
    if (owner.host !== hostname()) return
    try {
      process.kill(owner.pid, 0)
      return
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') return
    }
  }
  try {
    unlinkSync(lockPath)
  } catch {
    // Another waiter removed it.
  }
}

/**
 * Exclusive cross-process lock on a sibling lock file (`id_ed25519.lock`): one O_EXCL write of
 * hostname+pid, wait and retry while another process holds it, unlink on release. Never hangs:
 * a wait past `waitMs` throws naming the lock path.
 */
async function withMelliferaRequesterKeyLock<T>(
  dir: string,
  body: () => Promise<T>,
  options?: MelliferaRequesterKeyLockOptions,
): Promise<T> {
  const waitMs = options?.waitMs ?? REQUESTER_KEY_LOCK_WAIT_MS
  const graceMs = options?.graceMs ?? REQUESTER_KEY_LOCK_GRACE_MS
  const lockPath = join(dir, `${MELLIFERA_CACHE_REQUESTER_KEY}.lock`)
  const deadline = Date.now() + waitMs
  for (;;) {
    try {
      await writeFile(lockPath, requesterKeyLockBody(), { flag: 'wx', mode: 0o600 })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      const now = Date.now()
      if (now >= deadline) {
        throw new UsageError(
          `mellifera() could not acquire the requester key lock at ${lockPath}; remove it and retry`,
        )
      }
      breakStaleRequesterKeyLock(lockPath, { graceMs, waitMs, now })
      await new Promise<void>((resolve) => setTimeout(resolve, REQUESTER_KEY_LOCK_POLL_MS))
      continue
    }
    try {
      return await body()
    } finally {
      await unlink(lockPath).catch(() => {})
    }
  }
}

async function createMelliferaRequesterKeyPair(
  requesterKeyPath: string,
  pubPath: string,
  dir: string,
): Promise<void> {
  // Orphan .pub without a private half would make private+pub look like a torn pair after the
  // private rename; drop it only when the private file is absent.
  if (!existsSync(requesterKeyPath) && existsSync(pubPath)) {
    unlinkSync(pubPath)
  }
  const staging = await mkdtemp(join(dir, `.${MELLIFERA_CACHE_REQUESTER_KEY}-`))
  try {
    const made = await newKey(staging, 'mellifera')
    // Private half first, then public: a reader never sees a private file paired with another key's .pub.
    renameSync(made.file, requesterKeyPath)
    renameSync(`${made.file}.pub`, pubPath)
  } finally {
    rmSync(staging, { recursive: true, force: true })
  }
}

/** Generate an ed25519 key pair once in the cache (or at an auto path) and reuse it. */
export async function ensureMelliferaRequesterKey(
  requesterKeyPath: string,
  lockOptions?: MelliferaRequesterKeyLockOptions,
): Promise<void> {
  if (!isMelliferaCachePath(requesterKeyPath)) {
    if (!existsSync(requesterKeyPath)) {
      throw new UsageError(
        `mellifera() requester key ${requesterKeyPath} does not exist on the host`,
      )
    }
    return
  }
  const pub = `${requesterKeyPath}.pub`
  const dir = join(requesterKeyPath, '..')
  mkdirSync(dir, { recursive: true, mode: 0o700 })

  if (existsSync(requesterKeyPath) && existsSync(pub)) {
    if (await melliferaRequesterKeyPairMatches(requesterKeyPath, pub)) return
    throw new UsageError(
      `mellifera() requester key ${requesterKeyPath} and ${pub} do not match; remove them`,
    )
  }

  await withMelliferaRequesterKeyLock(
    dir,
    async () => {
      if (existsSync(requesterKeyPath) && existsSync(pub)) {
        if (await melliferaRequesterKeyPairMatches(requesterKeyPath, pub)) return
        throw new UsageError(
          `mellifera() requester key ${requesterKeyPath} and ${pub} do not match; remove them`,
        )
      }
      if (existsSync(requesterKeyPath) && !existsSync(pub)) {
        throw new UsageError(
          `mellifera() requester key ${requesterKeyPath} exists without ${pub}; remove it or add the public half`,
        )
      }
      await createMelliferaRequesterKeyPair(requesterKeyPath, pub, dir)
    },
    lockOptions,
  )
}
