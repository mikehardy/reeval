// The Host sandbox descriptor's plain-data contract: what `host()` returns and what a declaration
// tree from any language carries. The type in types.ts has the TSDoc; `_SameAsSchema` holds the
// two together.
import { z } from 'zod'
import { UsageError } from '../errors.ts'
import type { HostSandboxDescriptor } from '../types.ts'
import { type Assert, closest, got, type Issue, nonEmpty, refusal, type Same } from './shared.ts'

const fields = {
  id: nonEmpty().optional(),
  maxConcurrent: z.number().optional(),
}

export const hostSandboxSchema = z.strictObject({
  kind: z.literal('host'),
  ...fields,
  dir: nonEmpty().optional(),
})

/** `host()`'s argument: the descriptor's fields, with `dir` relative or a `file:` URL. */
export const hostOptionsSchema = z.strictObject({
  ...fields,
  dir: z.union([nonEmpty(), z.instanceof(URL).refine((u) => u.protocol === 'file:')]).optional(),
})

/** `host()`'s argument, as users write it. */
export type HostOptions = Omit<HostSandboxDescriptor, 'kind' | 'dir'> & {
  /** Relative to the file that calls `host()`, or an absolute path or `URL`. */
  dir?: string | URL
}

export type _SameAsSchema = [
  Assert<Same<z.infer<typeof hostSandboxSchema>, HostSandboxDescriptor>>,
  Assert<Same<keyof z.infer<typeof hostSandboxSchema>, keyof HostSandboxDescriptor>>,
  Assert<Same<z.input<typeof hostOptionsSchema>, HostOptions>>,
]

function explainHost(issue: Issue, value: unknown): string {
  if (issue.code === 'unrecognized_keys' && issue.path.length === 0) {
    const key = issue.keys[0] as string
    const near = closest(key, ['id', 'dir', 'maxConcurrent'])
    return `Unknown host() option "${key}".${near ? ` Did you mean "${near}"?` : ''}`
  }
  const key = String(issue.path[0])
  const v = (value as Record<string, unknown>)[key]
  if (key === 'maxConcurrent') {
    return `host({ maxConcurrent }) takes a whole number of at least 1 (got ${got(v)})`
  }
  if (key === 'dir') {
    return `host({ dir }) must be a non-empty path or file: URL (got ${got(v)})`
  }
  if (key === 'kind') return `a host sandbox's kind is "host" (got ${got(v)})`
  return `host({ ${key} }) must be a non-empty string (got ${got(v)})`
}

/** `host()`'s options, checked; throws reeval's sentence for the first problem. */
export function checkHostOptions(options: HostOptions): void {
  const problem = refusal(hostOptionsSchema, options, explainHost)
  if (problem) throw new UsageError(problem)
  if (
    options.maxConcurrent !== undefined &&
    (!Number.isInteger(options.maxConcurrent) || options.maxConcurrent < 1)
  ) {
    throw new UsageError(
      `host({ maxConcurrent }) takes a whole number of at least 1 (got ${got(options.maxConcurrent)})`,
    )
  }
}

/** What's wrong with a Host descriptor from any source, or undefined; `maxConcurrent` aside. */
export const hostProblem = (value: HostSandboxDescriptor) =>
  refusal(hostSandboxSchema, value, explainHost, { skip: ['maxConcurrent'] })
