// The compare option's plain-data contract: the baseline, its variants and the lift they need.
// Environments in it are checked by whichever schema the caller passes (an
// `Environment` from `defineEnvironment`, or environment data from another language).
import { z } from 'zod'
import { isObjectLike } from '../object.ts'
import type { Agent, CompareOptions, Environment } from '../types.ts'
import { FACTORY, harnessDescriptorSchema, harnessProblem } from './harness.ts'
import { type Assert, type Issue, refusal, type Same } from './shared.ts'

/** The compare object, with environments checked by `environment`. */
export const compareSchema = <E extends z.ZodType>(environment: E) =>
  z.strictObject({
    baseline: environment,
    variants: z.array(environment).min(1),
    agents: z.array(z.union([z.string(), harnessDescriptorSchema])).optional(),
  })

const authoredCompare = compareSchema(z.custom<Environment>())

export type _SameAsSchema = [
  Assert<Same<z.infer<typeof authoredCompare>, CompareOptions<Environment>>>,
  Assert<Same<keyof z.infer<typeof authoredCompare>, keyof CompareOptions<Environment>>>,
]

const describe = (value: unknown) => {
  if (Array.isArray(value)) return `a list of ${value.length}`
  if (typeof value === 'object' && value !== null) {
    const keys = Object.keys(value)
    return keys.length ? `an object with ${keys.map((k) => `"${k}"`).join(', ')}` : 'an object'
  }
  return JSON.stringify(value) ?? String(value)
}

function explain(where: string) {
  return (issue: Issue, value: unknown): string => {
    const spec = value as Record<string, unknown>
    if (issue.code === 'unrecognized_keys' && issue.path.length === 0) {
      const key = issue.keys[0] as string
      if (key === 'minLift') {
        return `compare.minLift was removed in ${where}. Move it to the eval's gate: gate: minLift(${describe(spec.minLift)}).`
      }
      return `Unknown compare option "${key}" in ${where}. compare takes ${Object.keys(compareSchema(z.any()).shape).join(', ')}.`
    }
    const [key, index] = issue.path as [string, number?]
    const v = spec[key]
    switch (key) {
      case 'baseline':
        if (v === undefined) return noBaseline(where)
        if (Array.isArray(v)) {
          return `compare.baseline in ${where} takes one environment (got ${v.map((e) => (e as { name?: string } | null)?.name ?? describe(e)).join(', ')}). For a grid without a compare, use environment.`
        }
        return `compare.baseline in ${where} must be an environment from defineEnvironment (got ${describe(v)}). It is what each variant is measured against; variants are not layered on it.`
      case 'agents': {
        const item = index === undefined ? undefined : (v as unknown[])[index]
        const harness = (item as { harness?: string } | null)?.harness
        const problem = harness && harness in FACTORY ? harnessProblem(item as Agent) : undefined
        return problem
          ? `compare.agents in ${where}: ${problem}`
          : `compare.agents in ${where} must be a list of agent ids, e.g. agents: ['cursor:composer-2.5'] (got ${describe(index === undefined ? v : item)})`
      }
      default:
        return index === undefined
          ? `compare has no variants in ${where}. Give at least one environment.`
          : `compare.variants in ${where} must be environments from defineEnvironment (got ${describe((v as unknown[])[index])}). Variants share the eval's prompt and graders; if a variant needs different graders, write a separate eval.`
    }
  }
}

/** The order the hand-written checks ran in, so the first refusal stays the same. */
const ORDER = ['baseline', 'gate', 'minLift', 'agents', 'variants']

const noBaseline = (where: string) =>
  `compare in ${where} has no baseline. Name it: compare: { baseline: app, variants: [...] }.`

/**
 * What's wrong with a compare object whose environments `environment` checks, or undefined.
 * `where` names the group or eval it's set on.
 */
export function compareProblem(value: unknown, where: string, environment: z.ZodType) {
  if (Array.isArray(value)) {
    return `compare in ${where} must be an object, not a list. Use compare: { baseline, variants: [...] }.`
  }
  if (isObjectLike(value) && 'control' in value) {
    return `Unknown compare option "control" in ${where}. Did you mean "baseline"?`
  }
  if (!isObjectLike(value) || !Array.isArray(value.variants)) {
    return `compare in ${where} takes { baseline, variants } (got ${describe(value)}). Use compare: { baseline: a, variants: [b, c], agents? }.`
  }
  return refusal(compareSchema(environment), value, explain(where), { order: ORDER })
}
