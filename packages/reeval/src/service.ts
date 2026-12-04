import { existsSync, statSync } from 'node:fs'
import { dirname } from 'node:path'
import { SERVICE_NAME, serviceSpecSchema } from './contract/service.ts'
import { closest, genericProblem, got, refusal } from './contract/shared.ts'
import { callerDir, DefinitionError, toPath } from './environment.ts'
import { isObjectLike } from './object.ts'
import type { Service, ServiceSpec } from './types.ts'

const SPEC_KEYS = [
  'image',
  'dockerfile',
  'context',
  'files',
  'env',
  'command',
  'port',
  'ready',
  'setup',
]

/** Declares a service: a container beside each trial's sandbox, started by `c.service`. */
export function defineService(name: string, spec: ServiceSpec): Service {
  if (typeof name !== 'string' || !SERVICE_NAME.test(name)) {
    throw new DefinitionError(
      `defineService needs a name of lowercase letters, digits and "-", at most 63, starting and ending with a letter or digit (got ${got(name)}). It's the service's hostname in the sandbox.`,
    )
  }
  const where = `defineService(${JSON.stringify(name)})`
  if (!isObjectLike(spec) || Array.isArray(spec)) {
    throw new DefinitionError(`${where} needs an options object (got ${got(spec)})`)
  }
  const raw = spec as Record<string, unknown>
  const unknown = Object.keys(raw).find((key) => !SPEC_KEYS.includes(key))
  if (unknown !== undefined) {
    const near = closest(unknown, SPEC_KEYS)
    throw new DefinitionError(
      `Unknown field "${unknown}" in ${where}.${near ? ` Did you mean "${near}"?` : ` It takes ${SPEC_KEYS.join(', ')}.`}`,
    )
  }
  if (raw.image !== undefined && raw.dockerfile !== undefined) {
    throw new DefinitionError(`${where} takes image or dockerfile, not both.`)
  }
  if (raw.image === undefined && raw.dockerfile === undefined) {
    throw new DefinitionError(
      `${where} needs image or dockerfile: image: 'postgres:16', or dockerfile: './Dockerfile'.`,
    )
  }
  if (raw.image !== undefined && raw.context !== undefined) {
    throw new DefinitionError(`${where}: context goes with dockerfile, not image.`)
  }
  const problem = refusal(
    serviceSpecSchema,
    spec,
    (issue, value) => `${where}: ${genericProblem('', issue, value)}`,
  )
  if (problem) throw new DefinitionError(problem)
  const own = structuredClone(spec)
  if (own.dockerfile !== undefined) {
    const base = callerDir() ?? process.cwd()
    const dockerfile = toPath(own.dockerfile, base)
    if (!existsSync(dockerfile) || !statSync(dockerfile).isFile()) {
      throw new DefinitionError(
        `${where}: dockerfile ${dockerfile} doesn't exist. Paths are relative to the file that calls defineService().`,
      )
    }
    own.dockerfile = dockerfile
    own.context = own.context === undefined ? dirname(dockerfile) : toPath(own.context, base)
  }
  const service: Service = {
    ...own,
    kind: 'service',
    name,
    url: { kind: 'service-url', service: name },
  }
  return Object.freeze(service)
}
