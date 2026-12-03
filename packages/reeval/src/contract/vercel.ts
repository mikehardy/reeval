// The Vercel Sandbox provider's plain-data contract: what `vercel()` returns and what a config
// from any language carries, and the internal sandbox `place()` makes of a docker() on it. The
// types in types.ts are the ones users hover, held to these schemas by `_SameAsSchema` below.
import { z } from 'zod'
import { UsageError } from '../errors.ts'
import type {
  VercelProviderDescriptor,
  VercelSandboxDescriptor,
  VercelToken,
  VercelVcpus,
} from '../types.ts'
import {
  BOAT_PREFIX,
  BOAT_PREFIX_MAX,
  BOAT_TRIALS_PER_MACHINE_MAX,
  SANDBOX_KEYS,
  sandboxKeyMessage,
} from './boat.ts'
import { VAR } from './plain.ts'
import { oneRecipe, recipeFields } from './recipe.ts'
import { type Assert, closest, got, type Issue, nonEmpty, refusal, type Same } from './shared.ts'

export const VERCEL_PREFIX = BOAT_PREFIX
export const VERCEL_PREFIX_MAX = BOAT_PREFIX_MAX
export const VERCEL_TRIALS_PER_MACHINE_MAX = BOAT_TRIALS_PER_MACHINE_MAX

const tokenSchema = z.strictObject({ kind: z.literal('secret'), from: z.string().regex(VAR) })
const prefixSchema = z.string().max(VERCEL_PREFIX_MAX).regex(VERCEL_PREFIX)
const vcpusSchema = z.union([
  z.literal(1),
  z.literal(2),
  z.literal(4),
  z.literal(6),
  z.literal(8),
  z.literal(10),
  z.literal(12),
  z.literal(14),
  z.literal(16),
  z.literal(18),
  z.literal(20),
  z.literal(22),
  z.literal(24),
  z.literal(26),
  z.literal(28),
  z.literal(30),
  z.literal(32),
])
const VERCEL_REGION = /^[a-z0-9-]+$/
const regionSchema = z.string().regex(VERCEL_REGION)
const trialsSchema = z.number().int().min(1).max(VERCEL_TRIALS_PER_MACHINE_MAX)

const machineFields = {
  vcpus: vcpusSchema.optional(),
  region: regionSchema.optional(),
  failoverRegions: z.array(regionSchema).min(1).optional(),
  maxConcurrent: z.number().int().min(1).optional(),
  reuse: z.boolean().optional(),
  trialsPerMachine: trialsSchema.optional(),
}

const checkFailoverRegions = (
  value: { region?: string; failoverRegions?: string[] },
  ctx: z.RefinementCtx,
) => {
  if (!value.failoverRegions) return
  const seen = new Set<string>(value.region ? [value.region] : [])
  for (const r of value.failoverRegions) {
    if (seen.has(r)) {
      ctx.addIssue({
        code: 'custom',
        path: ['failoverRegions'],
        message:
          r === value.region
            ? `failoverRegions repeats region ${JSON.stringify(r)}`
            : `failoverRegions repeats ${JSON.stringify(r)}`,
      })
      return
    }
    seen.add(r)
  }
}

export const vercelProviderSchema = z
  .strictObject({
    kind: z.literal('vercel'),
    token: tokenSchema.optional(),
    teamId: nonEmpty().optional(),
    projectId: nonEmpty().optional(),
    prefix: prefixSchema,
    ...machineFields,
  })
  .superRefine(checkFailoverRegions)

export const vercelSandboxSchema = z
  .strictObject({
    kind: z.literal('vercel'),
    id: nonEmpty().optional(),
    token: tokenSchema.optional(),
    teamId: nonEmpty().optional(),
    projectId: nonEmpty().optional(),
    prefix: prefixSchema,
    ...recipeFields,
    dockerfile: nonEmpty().optional(),
    ...machineFields,
  })
  .superRefine(oneRecipe)
  .superRefine(checkFailoverRegions)

/** `createVercel()`'s argument: the account, team/project overrides and naming every sandbox shares. */
export type CreateVercelOptions = {
  /**
   * The host variable with the Vercel token, as `secret.fromEnv('VERCEL_TOKEN')`. Optional: when
   * omitted, reads `VERCEL_TOKEN` if set, else falls back to `@vercel/sandbox`'s CLI/OIDC auth.
   */
  token?: VercelToken
  /** Vercel team id override; defaults to `VERCEL_TEAM_ID` or local CLI auth. */
  teamId?: string
  /**
   * Vercel project id override; defaults to `VERCEL_PROJECT_ID`, else auto-creates
   * `reeval-sandbox` under the team.
   */
  projectId?: string
  /** The start of every sandbox name. Default `reeval`. */
  prefix?: string
}

/** `vercel()`'s argument. */
export type VercelOptions = Omit<
  VercelProviderDescriptor,
  'kind' | 'token' | 'teamId' | 'projectId' | 'prefix'
>

export const createVercelOptionsSchema = z.strictObject({
  token: tokenSchema.optional(),
  teamId: nonEmpty().optional(),
  projectId: nonEmpty().optional(),
  prefix: prefixSchema.optional(),
})

export const vercelOptionsSchema = z.strictObject(machineFields).superRefine(checkFailoverRegions)

export type _SameAsSchema = [
  Assert<Same<z.infer<typeof vercelSandboxSchema>, VercelSandboxDescriptor>>,
  Assert<Same<keyof z.infer<typeof vercelSandboxSchema>, keyof VercelSandboxDescriptor>>,
  Assert<Same<z.infer<typeof vercelProviderSchema>, VercelProviderDescriptor>>,
  Assert<Same<keyof z.infer<typeof vercelProviderSchema>, keyof VercelProviderDescriptor>>,
  Assert<Same<z.infer<typeof tokenSchema>, VercelToken>>,
  Assert<Same<z.infer<typeof vcpusSchema>, VercelVcpus>>,
  Assert<Same<z.input<typeof createVercelOptionsSchema>, CreateVercelOptions>>,
  Assert<Same<z.input<typeof vercelOptionsSchema>, VercelOptions>>,
]

const SIZING = 'set vcpus to 1 or an even number from 2 to 32 (2 GB RAM per vCPU)'

const NOT_ON_VERCEL: Record<string, string> = {
  root: 'the agent, setup steps and checks run as the unprivileged reeval user, and a Vercel sandbox has no root mode yet',
  capabilities: 'a Vercel sandbox has no container capabilities to add',
  devices: 'a Vercel sandbox gets no host devices',
  memory: SIZING,
  cpus: SIZING,
  swap: SIZING,
  pids: 'a Vercel sandbox has no process limit to set',
  engine: 'vercel() runs on Vercel Sandbox, not a local container engine',
  type: SIZING,
  size: SIZING,
}

const HINTS: Record<string, string> = {
  slotsPerMachine: 'trialsPerMachine',
  concurrency: 'maxConcurrent',
  apiKey: 'token',
}

const ORDER = ['vcpus', 'region', 'failoverRegions', 'maxConcurrent', 'reuse', 'trialsPerMachine']
const CREATE_ORDER = ['token', 'teamId', 'projectId', 'prefix']

function explain(fn: string) {
  return (issue: Issue, value: unknown): string => {
    const options = (value ?? {}) as Record<string, unknown>
    if (issue.code === 'unrecognized_keys' && issue.path.length === 0) {
      const key = issue.keys[0] as string
      if (SANDBOX_KEYS.includes(key)) return sandboxKeyMessage(fn, key)
      if (NOT_ON_VERCEL[key]) return `${fn}() doesn't take ${key}: ${NOT_ON_VERCEL[key]}.`
      const known = fn === 'createVercel' ? CREATE_ORDER : ORDER
      const near = HINTS[key] ?? closest(key, known)
      return `Unknown ${fn}() option "${key}".${near ? ` Did you mean "${near}"?` : ''}`
    }
    const key = String(issue.path[0])
    const v = options[key]
    switch (key) {
      case 'token':
        return typeof v === 'string'
          ? `${fn}({ token }) takes the host variable that holds the token, never the token: token: secret.fromEnv('VERCEL_TOKEN'), with secret from a defineConfig callback. The token stays on the host.`
          : `${fn}({ token }) takes secret.fromEnv('<HOST_VARIABLE>') (got ${got(v)})`
      case 'teamId':
        return `${fn}({ teamId }) must be a non-empty string (got ${got(v)})`
      case 'projectId':
        return `${fn}({ projectId }) must be a non-empty string (got ${got(v)})`
      case 'prefix':
        return `${fn}({ prefix }) takes lowercase letters, digits and dashes, starting and ending with a letter or digit, at most ${VERCEL_PREFIX_MAX} characters, e.g. prefix: 'acme-evals' (got ${got(v)})`
      case 'vcpus':
        return `${fn}({ vcpus }) must be 1 or an even number from 2 to 32 (2 GB RAM per vCPU, got ${got(v)})`
      case 'region':
        return `${fn}({ region }) must be a non-empty Vercel region name, e.g. 'iad1' (got ${got(v)})`
      case 'failoverRegions':
        return issue.code === 'custom' && issue.message
          ? `${fn}({ failoverRegions }): ${issue.message}`
          : `${fn}({ failoverRegions }) must be a non-empty array of Vercel region names (got ${got(v)})`
      case 'maxConcurrent':
        return `${fn}({ maxConcurrent }) takes a whole number of at least 1 (got ${got(v)})`
      case 'reuse':
        return `${fn}({ reuse }) is true or false (got ${got(v)})`
      case 'trialsPerMachine':
        return `${fn}({ trialsPerMachine }) is a whole number from 1 to ${VERCEL_TRIALS_PER_MACHINE_MAX} (got ${got(v)})`
      case 'kind':
        return `a Vercel provider's kind is "vercel" (got ${got(v)})`
      default:
        return `${fn}({ ${key} }) is invalid (got ${got(v)})`
    }
  }
}

/** `createVercel()`'s options, checked; throws reeval's sentence for the first problem. */
export function checkCreateVercelOptions(options: unknown): void {
  const problem = refusal(createVercelOptionsSchema, options, explain('createVercel'), {
    order: CREATE_ORDER,
  })
  if (problem) throw new UsageError(problem)
}

/** `vercel()`'s options, checked; throws reeval's sentence for the first problem. */
export function checkVercelOptions(options: unknown): void {
  const problem = refusal(vercelOptionsSchema, options, explain('vercel'), { order: ORDER })
  if (problem) throw new UsageError(problem)
}

/** What's wrong with a Vercel provider from any source, or undefined. */
export const vercelProviderProblem = (value: unknown) =>
  refusal(vercelProviderSchema, value, explain('vercel'), {
    order: ['kind', ...CREATE_ORDER, ...ORDER],
  })
