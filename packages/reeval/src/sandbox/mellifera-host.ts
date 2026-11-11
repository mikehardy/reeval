// Host-side Mellifera auth: envelope → origin/pins, trust → known_hosts cache, ed25519 requester key.
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { toPath } from '../environment.ts'
import { UsageError } from '../errors.ts'
import { cacheDir } from '../root.ts'
import { hostEnv } from '../secrets-file.ts'
import type { HostFile, MelliferaSandboxDescriptor } from '../types.ts'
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
 * Host file from an explicit option, an env path (must exist), or the auto cache path for `fileName`.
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
  const dir = melliferaCacheDir(input.cacheKey)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  return { kind: 'file', path: join(dir, input.fileName) }
}

/** True when `path` is under reeval's mellifera cache (auto-managed). */
export function isMelliferaCachePath(path: string): boolean {
  const root = join(cacheDir(), 'mellifera')
  return path === root || path.startsWith(`${root}/`) || path.startsWith(`${root}\\`)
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
 * Build a session: bearer, origin, pinned fetch when the envelope has pins, and ensure
 * auto known-hosts / requester key files exist.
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
    const why = error instanceof Error ? error.message : String(error)
    throw new UsageError(`mellifera() could not GET /v1/trust (${why})`)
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
        ? ` (${(body as { error: string }).error})`
        : ''
    throw new UsageError(`mellifera() GET /v1/trust answered HTTP ${res.status}${code}`)
  }
  if (!body || typeof body !== 'object') {
    throw new UsageError('mellifera() GET /v1/trust returned no trust bundle')
  }
  if (body.bastion === null || body.bastion === undefined) {
    throw new UsageError(
      'mellifera() needs bastion known hosts from GET /v1/trust, but the global returned bastion: null (set MELLIFERA_TRUST_BASTION_KNOWN_HOSTS on the global, or set MELLIFERA_KNOWN_HOSTS on the host)',
    )
  }
  if (typeof body.bastion.knownHosts !== 'string' || !body.bastion.knownHosts.trim()) {
    throw new UsageError(
      'mellifera() GET /v1/trust returned an empty bastion.knownHosts; set MELLIFERA_KNOWN_HOSTS on the host or fix the global trust file',
    )
  }
  mkdirSync(join(knownHostsPath, '..'), { recursive: true, mode: 0o700 })
  writeFileSync(knownHostsPath, body.bastion.knownHosts, { mode: 0o600 })
}

/** Generate an ed25519 key pair once in the cache (or at an auto path) and reuse it. */
export async function ensureMelliferaRequesterKey(requesterKeyPath: string): Promise<void> {
  if (!isMelliferaCachePath(requesterKeyPath)) {
    if (!existsSync(requesterKeyPath)) {
      throw new UsageError(
        `mellifera() requester key ${requesterKeyPath} does not exist on the host`,
      )
    }
    return
  }
  const pub = `${requesterKeyPath}.pub`
  if (existsSync(requesterKeyPath) && existsSync(pub)) return
  if (existsSync(requesterKeyPath) && !existsSync(pub)) {
    throw new UsageError(
      `mellifera() requester key ${requesterKeyPath} exists without ${pub}; remove it or add the public half`,
    )
  }
  const dir = join(requesterKeyPath, '..')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  // newKey writes id_ed25519 under dir; when the path is already …/id_ed25519, use that dir.
  const made = await newKey(dir, 'mellifera')
  if (made.file !== requesterKeyPath) {
    // newKey always uses id_ed25519 in dir, which matches MELLIFERA_CACHE_REQUESTER_KEY.
    throw new UsageError(`mellifera() could not create the requester key at ${requesterKeyPath}`)
  }
}
