// The Mellifera sandbox's plain-data contract: what `mellifera()` returns and what a declaration tree
// from any language carries.
import { z } from 'zod'
import { UsageError } from '../errors.ts'
import type { MelliferaApiKey, MelliferaMachineKind, MelliferaSandboxDescriptor } from '../types.ts'
import { hostFileSchema, VAR } from './plain.ts'
import { type Assert, closest, got, type Issue, nonEmpty, refusal, type Same } from './shared.ts'

export const MELLIFERA_KINDS = [
  'macos-self-hosted',
  'linux-self-hosted',
  'linux-nested-virt-self-hosted',
] as const

const apiKeySchema = z.strictObject({ kind: z.literal('secret'), from: z.string().regex(VAR) })
const kindSchema = z.enum(MELLIFERA_KINDS)

export const melliferaSandboxSchema = z.strictObject({
  kind: z.literal('mellifera'),
  id: nonEmpty().optional(),
  apiKey: apiKeySchema,
  baseUrl: apiKeySchema,
  knownHosts: hostFileSchema,
  requesterKey: hostFileSchema,
  size: kindSchema,
  maxConcurrent: z.number().optional(),
  trialsPerMachine: z.number().int().min(1).max(1).optional(),
})

export type CreateMelliferaOptions = {
  /** The host variable with the bearer key. Default `MELLIFERA_API_KEY`. */
  apiKey?: MelliferaApiKey
  /** The host variable with the core origin. Default `MELLIFERA_BASE_URL`. */
  baseUrl?: MelliferaApiKey
  /** The bastion known-hosts file. Default `MELLIFERA_KNOWN_HOSTS`. */
  knownHosts?: MelliferaSandboxDescriptor['knownHosts']
  /** The requester private key file. Default `MELLIFERA_REQUESTER_KEY`. */
  requesterKey?: MelliferaSandboxDescriptor['requesterKey']
}

export type MelliferaOptions = Omit<
  MelliferaSandboxDescriptor,
  'kind' | 'apiKey' | 'baseUrl' | 'knownHosts' | 'requesterKey'
>

export const createMelliferaOptionsSchema = z.strictObject({
  apiKey: apiKeySchema.optional(),
  baseUrl: apiKeySchema.optional(),
  knownHosts: hostFileSchema.optional(),
  requesterKey: hostFileSchema.optional(),
})

export const melliferaOptionsSchema = z.strictObject({
  id: nonEmpty().optional(),
  size: kindSchema,
  maxConcurrent: z.number().optional(),
  trialsPerMachine: z.number().int().min(1).max(1).optional(),
})

export type _SameAsSchema = [
  Assert<Same<z.infer<typeof melliferaSandboxSchema>, MelliferaSandboxDescriptor>>,
  Assert<Same<keyof z.infer<typeof melliferaSandboxSchema>, keyof MelliferaSandboxDescriptor>>,
  Assert<Same<z.infer<typeof kindSchema>, MelliferaMachineKind>>,
  Assert<Same<z.input<typeof melliferaOptionsSchema>, MelliferaOptions>>,
]

const ORDER = ['id', 'size', 'maxConcurrent', 'trialsPerMachine'] as const

function explain(fn: string) {
  return (issue: Issue, value: unknown): string => {
    const options = (value ?? {}) as Record<string, unknown>
    if (issue.code === 'unrecognized_keys' && issue.path.length === 0) {
      const key = issue.keys[0] as string
      const near = closest(key, [...ORDER])
      return `Unknown ${fn}() option "${key}".${near ? ` Did you mean "${near}"?` : ''}`
    }
    const key = String(issue.path[0])
    const v = options[key]
    switch (key) {
      case 'apiKey':
      case 'baseUrl':
        return `${fn}({ ${key} }) takes secret.fromEnv('<HOST_VARIABLE>') (got ${got(v)})`
      case 'knownHosts':
      case 'requesterKey':
        return `${fn}({ ${key} }) takes a host file path (got ${got(v)})`
      case 'size':
        return `${fn}({ size }) is one of ${MELLIFERA_KINDS.map((k) => `'${k}'`).join(', ')} (got ${got(v)})`
      case 'id':
        return `${fn}({ id }) must be a non-empty string (got ${got(v)})`
      case 'maxConcurrent':
        return `${fn}({ maxConcurrent }) takes a number (got ${got(v)})`
      case 'trialsPerMachine':
        return `${fn}({ trialsPerMachine }) is 1 on mellifera() (got ${got(v)})`
      case 'kind':
        return `a Mellifera sandbox's kind is "mellifera" (got ${got(v)})`
      default:
        return `${fn}({ ${key} }) is invalid (got ${got(v)})`
    }
  }
}

export function checkCreateMelliferaOptions(options: unknown): void {
  const problem = refusal(createMelliferaOptionsSchema, options, explain('createMellifera'), {
    order: ['apiKey', 'baseUrl', 'knownHosts', 'requesterKey'],
  })
  if (problem) throw new UsageError(problem)
}

export function checkMelliferaOptions(options: unknown): void {
  const problem = refusal(melliferaOptionsSchema, options, explain('mellifera'), {
    order: [...ORDER],
  })
  if (problem) throw new UsageError(problem)
}

export const melliferaProblem = (value: MelliferaSandboxDescriptor) =>
  refusal(melliferaSandboxSchema, value, explain('mellifera'), {
    order: ['kind', 'apiKey', 'baseUrl', 'knownHosts', 'requesterKey', ...ORDER],
    skip: ['maxConcurrent'],
  })
