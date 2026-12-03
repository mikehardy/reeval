import type { RunRecord, RunScope } from '../history/types.ts'
import { sha256Hex } from './sha256.ts'

/** JSON with every object's keys sorted and `undefined` members left out, so equal data hashes equal. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((v) => canonical(v ?? null)).join(',')}]`
  if (value && typeof value === 'object') {
    const members = Object.entries(value)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`)
    return `{${members.join(',')}}`
  }
  return JSON.stringify(value)
}

/** In the hashed input; bumped by any change to what `configKey` hashes or how. */
const CONFIG_KEY_VERSION = 2

const sorted = (list: readonly string[] | undefined) => (list ? [...list].sort() : undefined)

/** The run's scope, from its record alone; a record without `invocation` reads as one run with none. */
export function runScope(record: RunRecord): RunScope {
  const invocation = record.invocation
  const filters = invocation?.filters ?? []
  const tags = invocation?.tags ?? []
  const traits = invocation?.traits ?? []
  const { config } = record
  const key = {
    v: CONFIG_KEY_VERSION,
    suite: record.suite ?? null,
    invocation: {
      trials: invocation?.trials,
      filters: sorted(filters),
      tags: sorted(tags),
      traits: sorted(traits),
    },
    config: {
      environment: config.environment,
      trials: config.trials,
      bestOf: config.bestOf,
      judgeModel: config.judgeModel,
      threshold: config.threshold,
      timeoutMs: config.timeoutMs,
    },
    fingerprintScope: sorted(record.stack.fingerprintScope),
  }
  return {
    suite: record.suite ?? null,
    subset:
      filters.length > 0 ||
      tags.length > 0 ||
      traits.length > 0 ||
      invocation?.trials !== undefined,
    configKey: sha256Hex(canonical(key)),
  }
}
