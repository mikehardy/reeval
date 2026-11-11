// `reeval/sandbox/mellifera`: Mellifera pool grants as sandboxes.
import { existsSync } from 'node:fs'
import {
  type CreateMelliferaOptions,
  checkCreateMelliferaOptions,
  checkMelliferaOptions,
  type MelliferaOptions,
} from './contract/mellifera.ts'
import { callerDir, toPath } from './environment.ts'
import { UsageError } from './errors.ts'
import { hostEnv } from './secrets-file.ts'
import type { HostFile, MelliferaSandboxDescriptor } from './types.ts'

export type { CreateMelliferaOptions, MelliferaOptions } from './contract/mellifera.ts'
export type {
  MelliferaApiKey,
  MelliferaMachineKind,
  MelliferaSandboxDescriptor,
} from './types.ts'

export const MELLIFERA_API_KEY = 'MELLIFERA_API_KEY'
export const MELLIFERA_BASE_URL = 'MELLIFERA_BASE_URL'
export const MELLIFERA_KNOWN_HOSTS = 'MELLIFERA_KNOWN_HOSTS'
export const MELLIFERA_REQUESTER_KEY = 'MELLIFERA_REQUESTER_KEY'

const isOptions = (value: unknown) =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const pathEnv = (name: string, where: string): HostFile => {
  const path = hostEnv()[name]?.trim()
  if (!path) {
    throw new UsageError(`mellifera() needs ${name} set to the ${where} path on the host`)
  }
  const full = toPath(path, callerDir() ?? process.cwd())
  if (!existsSync(full)) {
    throw new UsageError(`mellifera() needs ${name} (${full}) to exist on the host`)
  }
  return { kind: 'file', path: full }
}

/**
 * A `mellifera()` for one Mellifera key and core: `apiKey` and `baseUrl` name the host variables
 * with the bearer key and core origin, and `knownHosts` / `requesterKey` name the bastion
 * known-hosts file and requester private key the grant's `connectUrl` expects.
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
    return {
      kind: 'mellifera',
      apiKey,
      baseUrl,
      knownHosts: options.knownHosts ?? pathEnv(MELLIFERA_KNOWN_HOSTS, 'bastion known-hosts file'),
      requesterKey:
        options.requesterKey ?? pathEnv(MELLIFERA_REQUESTER_KEY, 'requester private key file'),
      trialsPerMachine: 1,
      ...structuredClone(sandbox),
    }
  }
}

/**
 * One Mellifera grant per trial. The agent, setup steps and checks reach the guest over the
 * bastion `connectUrl` with the requester key and known-hosts file; credentials stay on the host
 * behind the egress gateway. Needs `egress: 'allow-all'`.
 */
export const mellifera = createMellifera()
