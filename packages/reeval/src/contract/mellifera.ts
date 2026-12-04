// The Mellifera sandbox's plain-data contract: what `mellifera()` returns and what a declaration tree
// from any language carries.
import { z } from 'zod'
import { UsageError } from '../errors.ts'
import type {
  MelliferaApiKey,
  MelliferaMachineKind,
  MelliferaRequires,
  MelliferaSandboxDescriptor,
} from '../types.ts'
import { hostFileSchema, VAR } from './plain.ts'
import { type Assert, closest, got, type Issue, nonEmpty, refusal, type Same } from './shared.ts'

export const MELLIFERA_KINDS = [
  'macos-self-hosted',
  'linux-self-hosted',
  'linux-nested-virt-self-hosted',
] as const

export const MELLIFERA_REQUIRE_ARCH = ['arm64', 'x86_64'] as const
export const MELLIFERA_REQUIRE_SIZE = ['S', 'M', 'L'] as const

const apiKeySchema = z.strictObject({ kind: z.literal('secret'), from: z.string().regex(VAR) })
const poolKindSchema = z.enum(MELLIFERA_KINDS)
const requiresSchema = z
  .strictObject({
    arch: z.enum(MELLIFERA_REQUIRE_ARCH).optional(),
    os: nonEmpty().optional(),
    image: nonEmpty().optional(),
    size: z.enum(MELLIFERA_REQUIRE_SIZE).optional(),
    xcode: z.array(nonEmpty()).optional(),
  })
  .optional()

export const melliferaSandboxSchema = z.strictObject({
  kind: z.literal('mellifera'),
  id: nonEmpty().optional(),
  apiKey: apiKeySchema,
  baseUrl: apiKeySchema,
  knownHosts: hostFileSchema,
  requesterKey: hostFileSchema,
  size: poolKindSchema,
  requires: requiresSchema,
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

/**
 * `mellifera()`'s argument. Authoring uses `kind` for the pool kind; the descriptor stores that
 * value as `size` (sandbox `kind` is the discriminator `"mellifera"`, and `resources.machine.size`
 * keeps the pool kind string).
 */
export type MelliferaOptions = {
  id?: string
  /** Pool kind for the grant (one of {@link MELLIFERA_KINDS}). */
  kind: MelliferaMachineKind
  /** Soft placement filters passed through to `POST /v1/pool/waits` `requires`. */
  requires?: MelliferaRequires
  maxConcurrent?: number
  trialsPerMachine?: number
}

export const createMelliferaOptionsSchema = z.strictObject({
  apiKey: apiKeySchema.optional(),
  baseUrl: apiKeySchema.optional(),
  knownHosts: hostFileSchema.optional(),
  requesterKey: hostFileSchema.optional(),
})

export const melliferaOptionsSchema = z.strictObject({
  id: nonEmpty().optional(),
  kind: poolKindSchema,
  requires: requiresSchema,
  maxConcurrent: z.number().optional(),
  trialsPerMachine: z.number().int().min(1).max(1).optional(),
})

export type _SameAsSchema = [
  Assert<Same<z.infer<typeof melliferaSandboxSchema>, MelliferaSandboxDescriptor>>,
  Assert<Same<keyof z.infer<typeof melliferaSandboxSchema>, keyof MelliferaSandboxDescriptor>>,
  Assert<Same<z.infer<typeof poolKindSchema>, MelliferaMachineKind>>,
  Assert<Same<z.infer<typeof requiresSchema>, MelliferaRequires | undefined>>,
  Assert<Same<z.input<typeof melliferaOptionsSchema>, MelliferaOptions>>,
]

const OPTION_ORDER = ['id', 'kind', 'requires', 'maxConcurrent', 'trialsPerMachine'] as const
const DESCRIPTOR_ORDER = [
  'kind',
  'apiKey',
  'baseUrl',
  'knownHosts',
  'requesterKey',
  'size',
  'requires',
  'maxConcurrent',
  'trialsPerMachine',
] as const

/** Other helpers' options, which `mellifera()` doesn't take, and what to do instead. */
const NOT_MELLIFERA: Record<string, string> = {
  size: "pick a pool kind with kind: 'linux-self-hosted' (or another MELLIFERA_KINDS value); requires.size is S, M or L",
  floors: 'mellifera() takes one kind; floors belong to Mellifera operator config, not reeval',
  kinds: "mellifera() takes one kind: kind: 'linux-self-hosted' (not a list)",
  type: "pick a pool kind with kind: 'linux-self-hosted'",
}

function explain(fn: string, mode: 'options' | 'descriptor') {
  return (issue: Issue, value: unknown): string => {
    const options = (value ?? {}) as Record<string, unknown>
    if (issue.code === 'unrecognized_keys' && issue.path.length === 0) {
      const key = issue.keys[0] as string
      if (NOT_MELLIFERA[key]) return `${fn}() doesn't take ${key}: ${NOT_MELLIFERA[key]}.`
      const near = closest(key, mode === 'options' ? [...OPTION_ORDER] : [...DESCRIPTOR_ORDER])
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
      case 'kind':
        if (mode === 'options') {
          return `${fn}({ kind }) is one of ${MELLIFERA_KINDS.map((k) => `'${k}'`).join(', ')} (got ${got(v)})`
        }
        return `a Mellifera sandbox's kind is "mellifera" (got ${got(v)})`
      case 'size':
        // Descriptor pool kind (authoring option is kind), or a mistaken options.size.
        return `${fn}({ kind }) is one of ${MELLIFERA_KINDS.map((k) => `'${k}'`).join(', ')} (got ${got(v)})`
      case 'requires': {
        const sub = issue.path[1]
        if (sub === 'arch') {
          return `${fn}({ requires.arch }) is 'arm64' or 'x86_64' (got ${got((v as { arch?: unknown })?.arch)})`
        }
        if (sub === 'size') {
          return `${fn}({ requires.size }) is 'S', 'M' or 'L' (got ${got((v as { size?: unknown })?.size)})`
        }
        if (sub === 'xcode') {
          return `${fn}({ requires.xcode }) takes a list of non-empty strings (got ${got((v as { xcode?: unknown })?.xcode)})`
        }
        if (sub === 'os' || sub === 'image') {
          return `${fn}({ requires.${String(sub)} }) must be a non-empty string (got ${got((v as Record<string, unknown>)?.[String(sub)])})`
        }
        return `${fn}({ requires }) takes { arch?, os?, image?, size?: 'S'|'M'|'L', xcode? } (got ${got(v)})`
      }
      case 'id':
        return `${fn}({ id }) must be a non-empty string (got ${got(v)})`
      case 'maxConcurrent':
        return `${fn}({ maxConcurrent }) takes a number (got ${got(v)})`
      case 'trialsPerMachine':
        return `${fn}({ trialsPerMachine }) is 1 on mellifera() (got ${got(v)})`
      default:
        return `${fn}({ ${key} }) is invalid (got ${got(v)})`
    }
  }
}

export function checkCreateMelliferaOptions(options: unknown): void {
  const problem = refusal(
    createMelliferaOptionsSchema,
    options,
    explain('createMellifera', 'options'),
    {
      order: ['apiKey', 'baseUrl', 'knownHosts', 'requesterKey'],
    },
  )
  if (problem) throw new UsageError(problem)
}

export function checkMelliferaOptions(options: unknown): void {
  const problem = refusal(melliferaOptionsSchema, options, explain('mellifera', 'options'), {
    order: [...OPTION_ORDER],
  })
  if (problem) throw new UsageError(problem)
}

export const melliferaProblem = (value: MelliferaSandboxDescriptor) =>
  refusal(melliferaSandboxSchema, value, explain('mellifera', 'descriptor'), {
    order: [...DESCRIPTOR_ORDER],
    skip: ['maxConcurrent'],
  })
