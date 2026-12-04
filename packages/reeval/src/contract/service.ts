// A service's plain-data contract: what `defineService` takes and returns, and what an eval's
// `services` carries from any language. `defineService` and the options check report its issues.
import { z } from 'zod'
import type { Service, ServiceReady, ServiceSpec } from '../types.ts'
import { hostFileSchema, secretSchema, serviceUrlSchema } from './plain.ts'
import {
  type Assert,
  durationSchema,
  genericProblem,
  got,
  nonEmpty,
  refusal,
  type Same,
} from './shared.ts'

/** A service's name: a DNS label, since it's the sandbox's hostname `<name>.reeval.internal`. */
export const SERVICE_NAME = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/

export const serviceReadySchema = z.strictObject({
  path: z.string().startsWith('/', 'must start with "/"').optional(),
  command: nonEmpty().optional(),
  timeout: durationSchema.optional(),
})

const fields = {
  files: z.record(z.string(), z.union([z.string(), hostFileSchema])).optional(),
  env: z.record(z.string(), z.union([z.string(), secretSchema])).optional(),
  command: nonEmpty().optional(),
  port: z
    .number()
    .int('must be a port, from 1 to 65535')
    .min(1, 'must be a port, from 1 to 65535')
    .max(65535, 'must be a port, from 1 to 65535'),
  ready: serviceReadySchema.optional(),
  setup: z.array(nonEmpty()).optional(),
}

const fromImage = { image: nonEmpty() }

const fromDockerfile = {
  dockerfile: nonEmpty(),
  context: nonEmpty().optional(),
}

export const serviceSpecSchema = z.union([
  z.strictObject({ ...fromImage, ...fields }),
  z.strictObject({ ...fromDockerfile, ...fields }),
])

const named = {
  kind: z.literal('service'),
  name: z.string().regex(SERVICE_NAME),
  url: serviceUrlSchema,
}

export const serviceSchema = z
  .union([
    z.strictObject({ ...fromImage, ...fields, ...named }),
    z.strictObject({ ...fromDockerfile, ...fields, ...named }),
  ])
  .refine((s) => s.url.service === s.name, {
    message: "must name the service's own name",
    path: ['url', 'service'],
  })

export type _SameAsSchema = [
  Assert<Same<z.infer<typeof serviceReadySchema>, ServiceReady>>,
  Assert<Same<z.infer<typeof serviceSpecSchema>, ServiceSpec>>,
  Assert<Same<z.infer<typeof serviceSchema>, Service>>,
]

/** reeval's sentence for an eval's `services` that isn't a list of `defineService` services, or undefined. */
export function servicesProblem(value: unknown, where: string): string | undefined {
  if (!Array.isArray(value)) {
    return `services in ${where} must be a list of services from defineService (got ${got(value)})`
  }
  for (const [i, service] of value.entries()) {
    const problem = refusal(
      serviceSchema,
      service,
      (issue, v) => `services[${i}] in ${where}: ${genericProblem('', issue, v)}`,
    )
    if (problem) {
      return (service as { kind?: unknown } | null)?.kind === 'service'
        ? problem
        : `services[${i}] in ${where} must be a service from defineService (got ${got(service)})`
    }
  }
  return undefined
}
