import type { Service, ServiceSpec } from './types.ts'

/** Declares a service: a container beside each trial's sandbox, started by `c.service`. */
export function defineService(_name: string, _spec: ServiceSpec): Service {
  throw new Error('not implemented: defineService')
}
