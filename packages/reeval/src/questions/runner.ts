// Unified eval-level question runner (shared by CLI `reeval run`, `reeval regrade --questions`,
// and Studio's `/ask` endpoint). Runs freeform questions with 7 read-only tools and `pairwise: true`
// questions via order-swapped `BlindedPairQuerySource` passes. Runtime errors are always non-gating.
import { generateText, type LanguageModel, Output, stepCountIs } from 'ai'
import { z } from 'zod'
import { type Pricer, pricerOf, tieredUsd } from '../cost.ts'
import { type HostModelSettings, hostModel, isFake } from '../explain/model.ts'
import type { VertexSettings } from '../gateway/vertex.ts'
import type { EvalEntry, TrialRecord } from '../history/types.ts'
import { loadPrices } from '../prices.ts'
import { redactSecrets } from '../redact.ts'
import { clip } from '../text.ts'
import type { FakeExplainModel, GatewayName } from '../types.ts'
import { BlindedPairQuerySource } from './blind.ts'
import { createQuestionTools } from './tools.ts'
import type {
  EvalQuerySource,
  EvalQuestionContext,
  FreeformQuestionAnswer,
  PairOrderJudgment,
  PairwisePairResult,
  PairwiseQuestionAnswer,
  PairwiseSummaryRow,
  QuestionAnswer,
  QuestionCitation,
  QuestionTokenUsage,
  QuestionTrace,
  QuestionTracePass,
  QuestionTraceToolCall,
} from './types.ts'

const MAX_TOOL_STEPS = 12
const REASONING_CAP = 500
const ANSWER_CAP = 4000

const FREEFORM_SYSTEM_PROMPT = `You answer a qualitative or investigative question about an evaluation run of coding agents.
You are given a preloaded summary of the eval, per-cell rollups, and every trial's metrics and failing graders.
You also have read-only tools to inspect diffs, transcripts (outline with per-step tokens/latency or full), tool calls, grader results, workspace files, search across trials, and run deterministic aggregations.
Never guess counts or arithmetic: use aggregate_trials when computing totals, medians, means, or distributions.
Cite specific trialIds (and optional step numbers or file paths) when making factual claims.
Be concise, grounded, and accurate.`

const PAIRWISE_SYSTEM_PROMPT = `You compare two blinded coding-agent trials (Candidate A and Candidate B) at the same task and answer one question about them.
Candidate labels A and B are randomly assigned; slot order conveys no meaning.
You are given a blinded summary of both candidates and read-only tools scoped strictly to Candidate A and Candidate B (get_trial_diff, get_trial_transcript, list_tool_calls, list_grader_results, get_trial_file, search_trials, aggregate_trials).
Inspect whatever evidence you need to answer the question fairly.
Return pick: "A" or "B" for the candidate favored by the question, or "tie" when evidence does not clearly separate them, along with concise reasoning.`

const freeformOutputSchema = z.object({
  answer: z.string(),
  citations: z
    .array(
      z.object({
        trialId: z.string(),
        step: z.number().int().min(1).optional(),
        file: z.string().optional(),
      }),
    )
    .optional(),
})

const pairwiseOutputSchema = z.object({
  pick: z.enum(['A', 'B', 'tie']),
  reasoning: z.string(),
})

export type QuestionModelSpec =
  | string
  | FakeExplainModel
  | { kind: 'language-model'; name: string; model: LanguageModel }

export type MatchedPair = {
  agentId: string
  baseline: string
  variant: string
  baselineTrial: TrialRecord
  variantTrial: TrialRecord
}

/**
 * Reconciles order-swapped pairwise passes into `win` | `loss` | `tie` | `inconsistent`:
 * - `ab` shows `Candidate A = baseline`, `Candidate B = variant`
 * - `ba` shows `Candidate A = variant`, `Candidate B = baseline`
 */
export function reconcilePairVerdict(
  ab: PairOrderJudgment,
  ba: PairOrderJudgment,
): PairwisePairResult['verdict'] {
  const abSide = ab.pick === 'B' ? 'variant' : ab.pick === 'A' ? 'baseline' : 'tie'
  const swappedSide = ba.pick === 'A' ? 'variant' : ba.pick === 'B' ? 'baseline' : 'tie'
  if (abSide === 'variant' && swappedSide === 'variant') return 'win'
  if (abSide === 'baseline' && swappedSide === 'baseline') return 'loss'
  if (abSide === 'tie' && swappedSide === 'tie') return 'tie'
  return 'inconsistent'
}

/**
 * Pairs `(baseline#i, variant#i)` per agent for a `compare` eval, skipping `infra_error` and
 * `skipped` trials (both `pass` and `fail` trials are eligible).
 */
export function matchPairwiseTrials(evalEntry: EvalEntry): MatchedPair[] {
  if (!evalEntry.compare) return []
  const eligible = (t: TrialRecord) => t.outcome === 'pass' || t.outcome === 'fail'
  const baselineCells = evalEntry.cells.filter((c) => c.role === 'baseline')
  const variantCells = evalEntry.cells.filter((c) => c.role === 'variant')
  const pairs: MatchedPair[] = []

  for (const baseCell of baselineCells) {
    const agentId = baseCell.agent?.id ?? baseCell.harness
    const baseName = baseCell.environment ?? evalEntry.compare.baseline
    const baseTrials = evalEntry.trials.filter((t) => t.cell === baseCell.key && eligible(t))
    const baseByKey = new Map(baseTrials.map((t) => [`${t.case ?? ''}\0${t.n}`, t]))

    for (const varCell of variantCells) {
      if ((varCell.agent?.id ?? varCell.harness) !== agentId) continue
      const varName = varCell.environment ?? varCell.variant ?? varCell.key
      const varTrials = evalEntry.trials
        .filter((t) => t.cell === varCell.key && eligible(t))
        .sort((a, b) =>
          (a.case ?? '') !== (b.case ?? '')
            ? (a.case ?? '') < (b.case ?? '')
              ? -1
              : 1
            : a.n - b.n,
        )
      for (const vt of varTrials) {
        const bt = baseByKey.get(`${vt.case ?? ''}\0${vt.n}`)
        if (!bt) continue
        pairs.push({
          agentId,
          baseline: baseName,
          variant: varName,
          baselineTrial: bt,
          variantTrial: vt,
        })
      }
    }
  }
  return pairs
}

function unblindText(
  text: string,
  order: 'ab' | 'ba',
  baselineName: string,
  variantName: string,
): string {
  const aName = order === 'ab' ? baselineName : variantName
  const bName = order === 'ab' ? variantName : baselineName
  return text.replace(/\bCandidate A\b/g, aName).replace(/\bCandidate B\b/g, bName)
}

function synthesizeReasoning(
  verdict: PairwisePairResult['verdict'],
  ab: PairOrderJudgment,
  ba: PairOrderJudgment,
  baselineName: string,
  variantName: string,
): string {
  const forwardReasoning = unblindText(ab.reasoning, 'ab', baselineName, variantName).trim()
  const swappedReasoning = unblindText(ba.reasoning, 'ba', baselineName, variantName).trim()
  if (verdict === 'inconsistent') {
    return clip(
      `Order-swapped passes disagreed (A/B picked ${ab.pick}, B/A picked ${ba.pick}).`,
      REASONING_CAP,
    )
  }
  if (!forwardReasoning && !swappedReasoning) return ''
  if (!swappedReasoning || forwardReasoning === swappedReasoning) {
    return clip(forwardReasoning, REASONING_CAP)
  }
  if (!forwardReasoning) return clip(swappedReasoning, REASONING_CAP)
  return clip(`${forwardReasoning} ${swappedReasoning}`, REASONING_CAP)
}

function zeroTokens(): QuestionTokenUsage {
  return { input: 0, output: 0 }
}

function addTokens(
  acc: QuestionTokenUsage,
  usage:
    | {
        inputTokens?: number
        outputTokens?: number
        inputTokenDetails?: { cacheReadTokens?: number; cacheWriteTokens?: number }
        outputTokenDetails?: { reasoningTokens?: number }
      }
    | undefined,
): void {
  if (!usage) return
  acc.input += usage.inputTokens ?? 0
  acc.output += usage.outputTokens ?? 0
  const cacheRead = usage.inputTokenDetails?.cacheReadTokens
  if (cacheRead) acc.cacheRead = (acc.cacheRead ?? 0) + cacheRead
  const cacheWrite = usage.inputTokenDetails?.cacheWriteTokens
  if (cacheWrite) acc.cacheWrite = (acc.cacheWrite ?? 0) + cacheWrite
  const reasoning = usage.outputTokenDetails?.reasoningTokens
  if (reasoning) acc.reasoning = (acc.reasoning ?? 0) + reasoning
}

function estimateCostUsd(
  tokens: QuestionTokenUsage,
  resolvedModel: string | undefined,
  modelName: string,
  pricer: Pricer | null,
): number {
  if (!pricer || (tokens.input === 0 && tokens.output === 0)) return 0
  const priced = (resolvedModel ? pricer(resolvedModel) : null) ?? pricer(modelName)
  if (!priced) return 0
  const usd = tieredUsd(
    {
      input: tokens.input,
      output: tokens.output,
      cacheRead: tokens.cacheRead ?? 0,
      cacheWrite: tokens.cacheWrite ?? 0,
      reasoning: tokens.reasoning ?? null,
    },
    priced.price,
    priced.tiers,
  )
  return Math.round(usd * 1e6) / 1e6
}

function errorText(error: unknown): string {
  return redactSecrets(
    (error instanceof Error ? error.message : String(error)).split('\n')[0] ?? '',
  )
}

function modelLabel(spec: QuestionModelSpec): string {
  if (typeof spec === 'string') return spec
  if (spec.kind === 'language-model') return spec.name
  return 'fake'
}

async function resolveLanguageModel(
  spec: Exclude<QuestionModelSpec, FakeExplainModel>,
  gateway: GatewayName | undefined,
  settings: HostModelSettings,
): Promise<LanguageModel> {
  if (typeof spec !== 'string') return spec.model
  return hostModel(spec, gateway, 'question model', settings)
}

function formatContextPrompt(question: string, context: EvalQuestionContext): string {
  return redactSecrets(
    [
      `Question: ${question}`,
      '',
      'Preloaded eval context (JSON):',
      JSON.stringify(context, null, 2),
    ].join('\n'),
  )
}

async function runFakeFreeform(
  fake: FakeExplainModel,
  question: string,
  source: EvalQuerySource,
  started: number,
): Promise<{ answer: FreeformQuestionAnswer; trace: QuestionTrace }> {
  const ctx = await source.getContext()
  const prompt = formatContextPrompt(question, ctx)
  try {
    const handler = fake.answer
    if (handler && typeof handler === 'object' && 'error' in handler) {
      throw new Error(handler.error)
    }
    const raw =
      handler === undefined
        ? 'fake answer'
        : typeof handler === 'function'
          ? await handler({ question, context: ctx, source })
          : handler
    const text = typeof raw === 'string' ? raw : (raw.answer ?? 'fake answer')
    const citations = typeof raw === 'string' ? undefined : raw.citations
    const answerText = clip(redactSecrets(text.trim()), ANSWER_CAP)
    const trace: QuestionTrace = {
      question,
      mode: 'freeform',
      model: 'fake',
      passes: [
        {
          system: FREEFORM_SYSTEM_PROMPT,
          prompt,
          toolCalls: [],
          output: { answer: answerText, ...(citations ? { citations } : {}) },
        },
      ],
    }
    return {
      answer: {
        mode: 'freeform',
        question,
        model: 'fake',
        costUsd: 0,
        durationMs: Date.now() - started,
        tokens: zeroTokens(),
        toolCalls: 0,
        answer: answerText,
        ...(citations?.length ? { citations } : {}),
      },
      trace,
    }
  } catch (error) {
    const why = errorText(error)
    return {
      answer: {
        mode: 'freeform',
        question,
        model: 'fake',
        costUsd: 0,
        durationMs: Date.now() - started,
        tokens: zeroTokens(),
        toolCalls: 0,
        answer: '',
        error: why,
      },
      trace: {
        question,
        mode: 'freeform',
        model: 'fake',
        passes: [{ system: FREEFORM_SYSTEM_PROMPT, prompt, toolCalls: [], error: why }],
      },
    }
  }
}

async function runFakePairwisePass(
  fake: FakeExplainModel,
  question: string,
  blind: BlindedPairQuerySource,
  label: string,
): Promise<{ judgment: PairOrderJudgment; pass: QuestionTracePass }> {
  const [ctx, diffA, diffB] = await Promise.all([
    blind.getContext(),
    blind.getTrialDiff({ trialId: 'A' }),
    blind.getTrialDiff({ trialId: 'B' }),
  ])
  const prompt = formatContextPrompt(question, ctx)
  const vote = fake.vote ?? 'tie'
  if (typeof vote === 'object' && 'error' in vote) {
    throw new Error(vote.error)
  }
  const picked =
    typeof vote === 'function'
      ? await vote({
          question,
          context: ctx,
          a: { diff: diffA.diff ?? '', files: diffA.files.map((f) => f.path) },
          b: { diff: diffB.diff ?? '', files: diffB.files.map((f) => f.path) },
          source: blind,
        })
      : vote
  const pick: PairOrderJudgment['pick'] = typeof picked === 'string' ? picked : picked.pick
  const reasoning =
    typeof picked === 'string' ? '' : clip(redactSecrets(picked.reasoning ?? ''), REASONING_CAP)
  const judgment: PairOrderJudgment = { pick, reasoning }
  return {
    judgment,
    pass: {
      label,
      system: PAIRWISE_SYSTEM_PROMPT,
      prompt,
      toolCalls: [],
      output: judgment,
    },
  }
}

export type RunQuestionOptions = {
  question: string
  pairwise?: boolean
  evalEntry: EvalEntry
  source: EvalQuerySource
  model: QuestionModelSpec
  gateway?: GatewayName
  fallbacks?: boolean
  vertex?: VertexSettings
  maxOutputTokens?: number
  signal?: AbortSignal
  pricer?: Pricer | null
}

/** Runs one freeform eval-level question with the 7 read-only tools. Never throws. */
export async function runFreeformQuestion(
  options: Omit<RunQuestionOptions, 'pairwise'>,
): Promise<{ answer: FreeformQuestionAnswer; trace: QuestionTrace }> {
  const started = Date.now()
  const modelName = modelLabel(options.model)
  if (isFake(options.model)) {
    return runFakeFreeform(options.model, options.question, options.source, started)
  }
  const tokens = zeroTokens()
  const toolTrace: QuestionTraceToolCall[] = []
  let prompt = ''
  try {
    const context = await options.source.getContext()
    prompt = formatContextPrompt(options.question, context)
    const tools = createQuestionTools({
      source: options.source,
      blinded: false,
      trace: toolTrace,
    })
    const lm = await resolveLanguageModel(options.model, options.gateway, {
      fallbacks: !!options.fallbacks,
      ...(options.vertex ? { vertex: options.vertex } : {}),
    })
    const result = await generateText({
      model: lm,
      system: FREEFORM_SYSTEM_PROMPT,
      prompt,
      tools,
      stopWhen: stepCountIs(MAX_TOOL_STEPS),
      output: Output.object({ schema: freeformOutputSchema, name: 'answer' }),
      ...(options.maxOutputTokens ? { maxOutputTokens: options.maxOutputTokens } : {}),
      maxRetries: 3,
      ...(options.signal ? { abortSignal: options.signal } : {}),
    })
    addTokens(tokens, result.totalUsage ?? result.usage)
    const resolvedModel = result.response?.modelId ?? undefined
    const out = result.output as z.infer<typeof freeformOutputSchema>
    const answerText = clip(redactSecrets(out.answer.trim()), ANSWER_CAP)
    const citations: QuestionCitation[] | undefined = out.citations?.length
      ? out.citations.map((c) => ({
          trialId: c.trialId,
          ...(c.step !== undefined ? { step: c.step } : {}),
          ...(c.file !== undefined ? { file: c.file } : {}),
        }))
      : undefined
    const costUsd = estimateCostUsd(tokens, resolvedModel, modelName, options.pricer ?? null)
    const trace: QuestionTrace = {
      question: options.question,
      mode: 'freeform',
      model: modelName,
      ...(resolvedModel ? { resolvedModel } : {}),
      passes: [
        {
          system: FREEFORM_SYSTEM_PROMPT,
          prompt,
          toolCalls: toolTrace,
          output: { answer: answerText, ...(citations ? { citations } : {}) },
        },
      ],
    }
    return {
      answer: {
        mode: 'freeform',
        question: options.question,
        model: modelName,
        ...(resolvedModel ? { resolvedModel } : {}),
        costUsd,
        durationMs: Date.now() - started,
        tokens,
        toolCalls: toolTrace.length,
        answer: answerText,
        ...(citations ? { citations } : {}),
      },
      trace,
    }
  } catch (error) {
    const why = errorText(error)
    return {
      answer: {
        mode: 'freeform',
        question: options.question,
        model: modelName,
        costUsd: estimateCostUsd(tokens, undefined, modelName, options.pricer ?? null),
        durationMs: Date.now() - started,
        tokens,
        toolCalls: toolTrace.length,
        answer: '',
        error: why,
      },
      trace: {
        question: options.question,
        mode: 'freeform',
        model: modelName,
        passes: [
          {
            system: FREEFORM_SYSTEM_PROMPT,
            prompt,
            toolCalls: toolTrace,
            error: why,
          },
        ],
      },
    }
  }
}

/** Runs one `pairwise: true` eval-level question with order-swapped blinding. Never throws. */
export async function runPairwiseQuestion(
  options: Omit<RunQuestionOptions, 'pairwise'>,
): Promise<{ answer: PairwiseQuestionAnswer; trace: QuestionTrace }> {
  const started = Date.now()
  const modelName = modelLabel(options.model)
  const matched = matchPairwiseTrials(options.evalEntry)
  const tokens = zeroTokens()
  const passes: QuestionTracePass[] = []
  const pairs: PairwisePairResult[] = []
  const served = new Set<string>()
  let totalToolCalls = 0
  let totalCostUsd = 0
  let firstError: string | undefined

  const runOrder = async (pair: MatchedPair, order: 'ab' | 'ba'): Promise<PairOrderJudgment> => {
    const slotA = order === 'ab' ? pair.baselineTrial : pair.variantTrial
    const slotB = order === 'ab' ? pair.variantTrial : pair.baselineTrial
    const blind = new BlindedPairQuerySource(options.source, {
      evalEntry: options.evalEntry,
      slotA,
      slotB,
    })
    const label = `${pair.baselineTrial.id} vs ${pair.variantTrial.id} (${order === 'ab' ? 'A/B' : 'B/A'})`
    if (isFake(options.model)) {
      const { judgment, pass } = await runFakePairwisePass(
        options.model,
        options.question,
        blind,
        label,
      )
      passes.push(pass)
      return judgment
    }

    const toolTrace: QuestionTraceToolCall[] = []
    const context = await blind.getContext()
    const prompt = formatContextPrompt(options.question, context)
    try {
      const tools = createQuestionTools({
        source: blind,
        blinded: true,
        trace: toolTrace,
      })
      const lm = await resolveLanguageModel(options.model, options.gateway, {
        fallbacks: !!options.fallbacks,
        ...(options.vertex ? { vertex: options.vertex } : {}),
      })
      const result = await generateText({
        model: lm,
        system: PAIRWISE_SYSTEM_PROMPT,
        prompt,
        tools,
        stopWhen: stepCountIs(MAX_TOOL_STEPS),
        output: Output.object({ schema: pairwiseOutputSchema, name: 'judgment' }),
        ...(options.maxOutputTokens ? { maxOutputTokens: options.maxOutputTokens } : {}),
        maxRetries: 3,
        ...(options.signal ? { abortSignal: options.signal } : {}),
      })
      const passTokens = zeroTokens()
      addTokens(passTokens, result.totalUsage ?? result.usage)
      addTokens(tokens, result.totalUsage ?? result.usage)
      totalToolCalls += toolTrace.length
      const passResolvedModel = result.response?.modelId ?? undefined
      if (passResolvedModel) served.add(passResolvedModel)
      totalCostUsd += estimateCostUsd(
        passTokens,
        passResolvedModel,
        modelName,
        options.pricer ?? null,
      )
      const out = result.output as z.infer<typeof pairwiseOutputSchema>
      const judgment: PairOrderJudgment = {
        pick: out.pick,
        reasoning: clip(redactSecrets(out.reasoning.trim()), REASONING_CAP),
      }
      passes.push({
        label,
        system: PAIRWISE_SYSTEM_PROMPT,
        prompt,
        toolCalls: toolTrace,
        output: judgment,
      })
      return judgment
    } catch (error) {
      totalToolCalls += toolTrace.length
      const why = errorText(error)
      passes.push({
        label,
        system: PAIRWISE_SYSTEM_PROMPT,
        prompt,
        toolCalls: toolTrace,
        error: why,
      })
      throw error
    }
  }

  for (const pair of matched) {
    if (options.signal?.aborted || firstError !== undefined) break
    try {
      const ab = await runOrder(pair, 'ab')
      if (options.signal?.aborted) break
      const ba = await runOrder(pair, 'ba')
      const verdict = reconcilePairVerdict(ab, ba)
      const reasoning = synthesizeReasoning(verdict, ab, ba, pair.baseline, pair.variant)
      pairs.push({
        agentId: pair.agentId,
        baseline: pair.baseline,
        variant: pair.variant,
        baselineTrialId: pair.baselineTrial.id,
        variantTrialId: pair.variantTrial.id,
        verdict,
        reasoning,
        orders: { ab, ba },
      })
    } catch (error) {
      firstError ??= errorText(error)
    }
  }

  const summaryMap = new Map<string, PairwiseSummaryRow>()
  for (const p of pairs) {
    const key = `${p.agentId}\0${p.baseline}\0${p.variant}`
    let row = summaryMap.get(key)
    if (!row) {
      row = {
        agentId: p.agentId,
        baseline: p.baseline,
        variant: p.variant,
        wins: 0,
        losses: 0,
        ties: 0,
        inconsistent: 0,
        total: 0,
      }
      summaryMap.set(key, row)
    }
    row.total++
    if (p.verdict === 'win') row.wins++
    else if (p.verdict === 'loss') row.losses++
    else if (p.verdict === 'tie') row.ties++
    else row.inconsistent++
  }

  const resolvedModel = served.size ? [...served].sort().join(', ') : undefined
  const costUsd = Math.round(totalCostUsd * 1e6) / 1e6
  const answer: PairwiseQuestionAnswer = {
    mode: 'pairwise',
    question: options.question,
    model: modelName,
    ...(resolvedModel ? { resolvedModel } : {}),
    costUsd,
    durationMs: Date.now() - started,
    tokens,
    toolCalls: totalToolCalls,
    summary: [...summaryMap.values()],
    pairs,
    ...(firstError !== undefined ? { error: firstError } : {}),
  }
  const trace: QuestionTrace = {
    question: options.question,
    mode: 'pairwise',
    model: modelName,
    ...(resolvedModel ? { resolvedModel } : {}),
    passes,
  }
  return { answer, trace }
}

/** Unified entry point for both freeform and pairwise questions (CLI, regrade, Studio). */
export async function runQuestion(
  options: RunQuestionOptions,
): Promise<{ answer: QuestionAnswer; trace: QuestionTrace }> {
  const pricer =
    options.pricer !== undefined
      ? options.pricer
      : typeof options.model === 'string'
        ? await loadPrices().then(pricerOf, () => null)
        : null
  const opts = { ...options, pricer }
  if (opts.pairwise) return runPairwiseQuestion(opts)
  return runFreeformQuestion(opts)
}

export type PlannedEvalQuestionCall = {
  /** 1-based position in the eval's `questions` list (`<eval>/questions/<n>.json`). */
  n: number
  question: string
  pairwise?: true
  model: QuestionModelSpec
  gateway?: GatewayName
  fallbacks?: boolean
  vertex?: VertexSettings
}

export type RunEvalQuestionsResult = Array<{
  n: number
  answer: QuestionAnswer
  trace: QuestionTrace
}>

/** Runs all planned questions for one eval sequentially or with bounded concurrency. */
export async function runEvalQuestions(options: {
  evalEntry: EvalEntry
  source: EvalQuerySource
  questions: PlannedEvalQuestionCall[]
  maxOutputTokens?: number
  signal?: AbortSignal
  onAnswer?: (answer: QuestionAnswer) => void
}): Promise<RunEvalQuestionsResult> {
  const needsPrice = options.questions.some((q) => typeof q.model === 'string')
  const pricer = needsPrice ? await loadPrices().then(pricerOf, () => null) : null
  const results: RunEvalQuestionsResult = []
  for (const q of options.questions) {
    if (options.signal?.aborted) break
    const { answer, trace } = await runQuestion({
      question: q.question,
      ...(q.pairwise ? { pairwise: true } : {}),
      evalEntry: options.evalEntry,
      source: options.source,
      model: q.model,
      ...(q.gateway ? { gateway: q.gateway } : {}),
      ...(q.fallbacks ? { fallbacks: q.fallbacks } : {}),
      ...(q.vertex ? { vertex: q.vertex } : {}),
      ...(options.maxOutputTokens ? { maxOutputTokens: options.maxOutputTokens } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
      pricer,
    })
    options.onAnswer?.(answer)
    results.push({ n: q.n, answer, trace })
  }
  return results
}
