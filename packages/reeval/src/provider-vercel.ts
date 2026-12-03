// `reeval/provider/vercel`: Vercel Sandboxes that run each trial's sandbox. This module only
// describes them; the Vercel Sandbox SDK (`@vercel/sandbox`, an optional peer) loads in the worker
// that starts one.
import {
  type CreateVercelOptions,
  checkCreateVercelOptions,
  checkVercelOptions,
  type VercelOptions,
} from './contract/vercel.ts'
import { UsageError } from './errors.ts'
import type { VercelProviderDescriptor } from './types.ts'

export type { CreateVercelOptions, VercelOptions } from './contract/vercel.ts'
export type { VercelProviderDescriptor, VercelToken, VercelVcpus } from './types.ts'

const isOptions = (value: unknown) =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * A `vercel()` for one Vercel account/team and name prefix: `token` names the host variable with
 * the API token (`secret.fromEnv('VERCEL_TOKEN')`, optional: when omitted, falls back to
 * `VERCEL_TOKEN` or `@vercel/sandbox`'s local CLI/OIDC auth), and `prefix` starts every sandbox
 * name reeval gives Vercel (`reeval` by default), so a run's cleanup deletes only its own.
 */
export function createVercel(
  options: CreateVercelOptions = {},
): (options?: VercelOptions) => VercelProviderDescriptor {
  if (!isOptions(options)) {
    throw new UsageError(`createVercel() takes an options object (got ${JSON.stringify(options)})`)
  }
  checkCreateVercelOptions(options)
  const token = options.token ? { kind: 'secret' as const, from: options.token.from } : undefined
  const teamId = options.teamId
  const projectId = options.projectId
  const prefix = options.prefix ?? 'reeval'
  return (machine: VercelOptions = {}) => {
    if (!isOptions(machine)) {
      throw new UsageError(`vercel() takes an options object (got ${JSON.stringify(machine)})`)
    }
    checkVercelOptions(machine)
    return {
      kind: 'vercel',
      ...(token !== undefined && { token }),
      ...(teamId !== undefined && { teamId }),
      ...(projectId !== undefined && { projectId }),
      prefix,
      ...structuredClone(machine),
    }
  }
}

/**
 * Vercel Sandboxes as the config's or a profile's `provider`. Each trial runs on a Firecracker
 * microVM (default `trialsPerMachine: 1`) or in an isolated container inside a pooled Docker-enabled
 * VM snapshot (`trialsPerMachine > 1`), with egress enforced and credentials kept on the host behind
 * an authenticated WebSocket egress gateway. Needs `npm i @vercel/sandbox` and Node >= 22.19.
 */
export const vercel = createVercel()
