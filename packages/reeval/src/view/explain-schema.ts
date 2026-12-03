// The Zod schemas of a `reeval explain` document, one per type in `./explain.ts`: the source of
// `schema/explain.schema.json` (`EXPLAIN_SCHEMAS`), and what a reader checks a saved or uploaded
// explanation against before it shows or sends it (`parsedExplanation`). Only `reeval/view/report`
// and the CLI load this module, so the `reeval/view` root stays free of zod.
import { z } from 'zod'
import { type Assert, dataProblem, type Same } from '../contract/shared.ts'
import type {
  ActionKind,
  AnomalyKind,
  Confidence,
  ExplainAction,
  ExplainAnomaly,
  ExplainBody,
  ExplainClaim,
  ExplainClaimRole,
  ExplainScope,
  ExplainValidation,
  Explanation,
  Level,
} from './explain.ts'
import { readableExplanation } from './record.ts'

const confidenceSchema = z.enum(['high', 'medium', 'low'])
const levelSchema = z.enum(['high', 'medium', 'low'])
const anomalyKindSchema = z.enum(['reeval-bug', 'eval-design', 'judge', 'noise', 'other'])
const actionKindSchema = z.enum(['skill', 'docs', 'eval', 'judge', 'reeval', 'harness'])
const roleSchema = z.enum(['finding', 'caveat', 'action'])
const trialRefsSchema = z.array(z.object({ trialId: z.string(), path: z.string() }))

const explainClaimSchema = z.object({
  text: z.string(),
  cites: z.array(z.string()),
  confidence: confidenceSchema,
  quotes: z.array(z.string()).optional(),
  unverifiedNumbers: z.array(z.string()).optional(),
  evalId: z.string().optional(),
  role: roleSchema.optional(),
  trials: trialRefsSchema.optional(),
})

const explainAnomalySchema = z.object({
  text: z.string(),
  kind: anomalyKindSchema,
  cites: z.array(z.string()),
  unverifiedNumbers: z.array(z.string()).optional(),
  evalId: z.string().optional(),
  role: roleSchema.optional(),
  trials: trialRefsSchema.optional(),
})

const explainActionSchema = z.object({
  title: z.string(),
  target: z.string(),
  kind: actionKindSchema,
  change: z.string(),
  expectedEffect: z.string(),
  verify: z.string().nullable(),
  verifyProblem: z.string().optional(),
  impact: levelSchema,
  effort: levelSchema,
  cites: z.array(z.string()),
  evalId: z.string().optional(),
  role: roleSchema.optional(),
  trials: trialRefsSchema.optional(),
})

const explainBodySchema = z.object({
  tldr: z.string(),
  whatHappened: z.array(explainClaimSchema),
  results: z.array(explainClaimSchema),
  why: z.array(explainClaimSchema),
  anomalies: z.array(explainAnomalySchema),
  actions: z.array(explainActionSchema),
  confidence: z.object({ overall: confidenceSchema, why: z.string() }),
})

const explainValidationSchema = z.object({
  citations: z.number(),
  invalid: z.array(z.string()),
  dropped: z.number(),
  commands: z.number(),
  invalidCommands: z.array(z.string()),
  unverifiedNumbers: z.number(),
})

const explainScopeSchema = z.object({
  kind: z.literal('run'),
  head: z.string(),
  base: z.string().nullable(),
  evals: z.string().nullable(),
})

/** A document's keys it doesn't list pass, unchecked: a newer reeval may have added them. */
export const explanationSchema = z.object({
  kind: z.literal('reeval-explain'),
  schemaVersion: z.literal(3),
  scope: explainScopeSchema,
  anchor: z.string(),
  inputs: z.object({
    records: z.array(z.object({ runId: z.string(), sha256: z.string() })),
    digestVersion: z.number(),
    digestHash: z.string(),
  }),
  promptVersion: z.string(),
  model: z.string(),
  resolvedModel: z.string().nullable(),
  route: z.enum(['direct', 'gateway', 'openrouter', 'vertex', 'fake']),
  usage: z.object({ inputTokens: z.number().nullable(), outputTokens: z.number().nullable() }),
  latencyMs: z.number(),
  createdAt: z.string(),
  author: z.string(),
  validation: explainValidationSchema,
  explain: explainBodySchema,
  trials: z.record(
    z.string(),
    z.object({ runId: z.string(), evalSlug: z.string(), trial: z.string() }),
  ),
  cited: z.record(z.string(), z.string()),
  error: z.string().optional(),
})

type _SameAsSchema = [
  Assert<Same<z.infer<typeof confidenceSchema>, Confidence>>,
  Assert<Same<z.infer<typeof levelSchema>, Level>>,
  Assert<Same<z.infer<typeof anomalyKindSchema>, AnomalyKind>>,
  Assert<Same<z.infer<typeof actionKindSchema>, ActionKind>>,
  Assert<Same<z.infer<typeof roleSchema>, ExplainClaimRole>>,
  Assert<Same<z.infer<typeof explainClaimSchema>, ExplainClaim>>,
  Assert<Same<z.infer<typeof explainAnomalySchema>, ExplainAnomaly>>,
  Assert<Same<z.infer<typeof explainActionSchema>, ExplainAction>>,
  Assert<Same<z.infer<typeof explainBodySchema>, ExplainBody>>,
  Assert<Same<z.infer<typeof explainValidationSchema>, ExplainValidation>>,
  Assert<Same<z.infer<typeof explainScopeSchema>, ExplainScope>>,
  Assert<Same<z.infer<typeof explanationSchema>, Explanation>>,
]

/**
 * Each named schema by the type in `./explain.ts` it validates: the `$defs` of the explain
 * document's JSON Schema snapshot (`pnpm schema:update`), which takes each def's descriptions from
 * that type.
 */
export const EXPLAIN_SCHEMAS: Record<string, z.ZodType> = {
  ActionKind: actionKindSchema,
  AnomalyKind: anomalyKindSchema,
  Confidence: confidenceSchema,
  ExplainAction: explainActionSchema,
  ExplainAnomaly: explainAnomalySchema,
  ExplainBody: explainBodySchema,
  ExplainClaim: explainClaimSchema,
  ExplainScope: explainScopeSchema,
  ExplainValidation: explainValidationSchema,
  Explanation: explanationSchema,
  Level: levelSchema,
}

/**
 * `value` as an explanation every reader can show: `readableExplanation`'s checks, then validated
 * against `explanationSchema`. One that isn't an explanation, has no `schemaVersion`, or has a
 * missing or mistyped field throws one sentence naming it; one from a newer reeval throws a
 * `NewerSchemaError`.
 */
export function parsedExplanation(value: unknown, what = 'This explanation'): Explanation {
  const v = value as { kind?: unknown; schemaVersion?: unknown } | null
  if (typeof v !== 'object' || v === null || Array.isArray(v) || v.kind !== 'reeval-explain') {
    throw new Error(`${what} isn't a reeval explanation: its kind isn't "reeval-explain"`)
  }
  if (typeof v.schemaVersion !== 'number') {
    throw new Error(`${what} has no schemaVersion, which every reeval explanation has`)
  }
  const doc = readableExplanation(value as Explanation, what)
  const problem = dataProblem(explanationSchema, doc, what, () => [])
  if (problem) throw new Error(problem)
  return doc
}
