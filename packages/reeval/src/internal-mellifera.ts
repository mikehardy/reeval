// `reeval/internal/mellifera`: Mellifera pool grants as sandboxes, not part of reeval's public API.
import {
  type CreateMelliferaOptions,
  checkCreateMelliferaOptions,
  checkMelliferaOptions,
  type MelliferaOptions,
} from './contract/mellifera.ts'
import { callerDir } from './environment.ts'
import { UsageError } from './errors.ts'
import {
  MELLIFERA_CACHE_KNOWN_HOSTS,
  MELLIFERA_CACHE_REQUESTER_KEY,
  MELLIFERA_DEFERRED_CACHE_KEY,
  resolveMelliferaHostFile,
  resolveMelliferaKeyMaterial,
} from './sandbox/mellifera-host.ts'
import { hostEnv } from './secrets-file.ts'
import type { MelliferaSandboxDescriptor } from './types.ts'

/** @internal */
export type { CreateMelliferaOptions, MelliferaOptions } from './contract/mellifera.ts'
/** @internal */
export type {
  MelliferaApiKey,
  MelliferaMachineKind,
  MelliferaRequires,
  MelliferaSandboxDescriptor,
} from './types.ts'

export const MELLIFERA_API_KEY = 'MELLIFERA_API_KEY'
export const MELLIFERA_BASE_URL = 'MELLIFERA_BASE_URL'
export const MELLIFERA_KNOWN_HOSTS = 'MELLIFERA_KNOWN_HOSTS'
export const MELLIFERA_REQUESTER_KEY = 'MELLIFERA_REQUESTER_KEY'

const isOptions = (value: unknown) =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * A `mellifera()` for one Mellifera key and core: `apiKey` and `baseUrl` name the host variables
 * with the bearer key and core origin, and `knownHosts` / `requesterKey` name the bastion
 * known-hosts file and requester private key the grant's `connectUrl` expects.
 *
 * Authenticate with a **service** `mlf1` key against the **global-only** socketless wait API.
 * Minted service keys default to a concurrent grant cap of **32**. Needs `egress: 'allow-all'`.
 *
 * Descriptor creation is pure when the key is unset: it does not throw and does not create
 * cache directories. An `mlf1` envelope in `apiKey` supplies the core origin and CA pins when
 * `baseUrl` is unset. When `knownHosts` / `requesterKey` (and their env defaults) are unset,
 * prepare opens a session that fills trust's bastion known hosts and a generated ed25519
 * requester key under the host cache (or materializes deferred auto paths once the key is set).
 *
 * @internal Not part of reeval's public API; it may change or go away in any release.
 */
export function createMellifera(
  options: CreateMelliferaOptions = {},
): (options: MelliferaOptions) => MelliferaSandboxDescriptor {
  if (!isOptions(options)) {
    throw new UsageError(
      `createMellifera() takes an options object (got ${JSON.stringify(options)})`,
    )
  }
  checkCreateMelliferaOptions(options)
  const apiKey = { kind: 'secret' as const, from: options.apiKey?.from ?? MELLIFERA_API_KEY }
  const baseUrl = { kind: 'secret' as const, from: options.baseUrl?.from ?? MELLIFERA_BASE_URL }
  return (sandbox: MelliferaOptions) => {
    if (!isOptions(sandbox)) {
      throw new UsageError(`mellifera() takes an options object (got ${JSON.stringify(sandbox)})`)
    }
    checkMelliferaOptions(sandbox)
    const env = hostEnv()
    const keyRaw = env[apiKey.from]?.trim()
    const knownFromEnv = Boolean(env[MELLIFERA_KNOWN_HOSTS]?.trim())
    const requesterFromEnv = Boolean(env[MELLIFERA_REQUESTER_KEY]?.trim())
    const needsAutoKnown = !options.knownHosts && !knownFromEnv
    const needsAutoRequester = !options.requesterKey && !requesterFromEnv
    let cacheKey = MELLIFERA_DEFERRED_CACHE_KEY
    if ((needsAutoKnown || needsAutoRequester) && keyRaw) {
      cacheKey = resolveMelliferaKeyMaterial(keyRaw, env[baseUrl.from]).cacheKey
    } else if (!needsAutoKnown && !needsAutoRequester) {
      cacheKey = 'unused'
    }
    const baseDir = callerDir() ?? process.cwd()
    // Authoring `kind` → descriptor `size` (sandbox `kind` is the discriminator; machine.size
    // keeps the pool kind string on the record).
    const { kind: poolKind, ...rest } = structuredClone(sandbox)
    return {
      kind: 'mellifera',
      apiKey,
      baseUrl,
      knownHosts: resolveMelliferaHostFile({
        option: options.knownHosts,
        envName: MELLIFERA_KNOWN_HOSTS,
        cacheKey,
        fileName: MELLIFERA_CACHE_KNOWN_HOSTS,
        baseDir,
      }),
      requesterKey: resolveMelliferaHostFile({
        option: options.requesterKey,
        envName: MELLIFERA_REQUESTER_KEY,
        cacheKey,
        fileName: MELLIFERA_CACHE_REQUESTER_KEY,
        baseDir,
      }),
      trialsPerMachine: 1,
      size: poolKind,
      ...rest,
    }
  }
}

/**
 * One Mellifera grant per trial. Pass `kind` (one of the pool kinds) and optional `requires`
 * (`arch`, `os`, `image`, `size` S|M|L, `xcode`) for wait filters. The agent, setup steps and
 * checks reach the guest over the bastion `connectUrl` with the requester key and known-hosts
 * file; credentials stay on the host behind the egress gateway. Needs `egress: 'allow-all'`.
 *
 * @internal Not part of reeval's public API; it may change or go away in any release.
 */
export const mellifera = createMellifera()
