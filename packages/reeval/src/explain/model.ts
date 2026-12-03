// The analysis model: a language model, routed like the judge (the first gateway in the config's
// list that serves it; with no list, its provider's own key). Evaluation models (typesafe-ai/*)
// score yes/no questions and can't write one.
import {
  generateText,
  type LanguageModel,
  type LanguageModelUsage,
  NoObjectGeneratedError,
  NoOutputGeneratedError,
  Output,
} from 'ai'
import { explainModelOf } from '../config.ts'
import { UsageError } from '../errors.ts'
import { gatewayScope, resolveModelGateway } from '../gateway/models.ts'
import { openRouterFallbacks, openRouterLanguageModel } from '../gateway/openrouter-models.ts'
import { vercelLanguageModel } from '../gateway/vercel-models.ts'
import {
  type VertexSettings,
  vertexLanguageModel,
  vertexSettings,
  vertexSettingsIn,
} from '../gateway/vertex.ts'
import { hostCall, isFakeJudge, judgeRoute } from '../judge/index.ts'
import type { FakeExplainModel, GatewayName, JudgeModel, ResolvedConfig } from '../types.ts'
import type { Digest } from './digest.ts'
import { type AnalysisOutput, analysisSchema, SYSTEM_PROMPT } from './schema.ts'

export type ResolvedAnalysisModel = {
  name: string
  route: 'direct' | 'gateway' | 'openrouter' | 'vertex' | 'fake'
  fake?: FakeExplainModel
  /** On OpenRouter, whether it may fail the call over to another upstream provider. */
  fallbacks?: boolean
  /** On vertex, the entry's project and regions. */
  vertex?: VertexSettings
}

export const isFake = (m: unknown): m is FakeExplainModel =>
  typeof m === 'object' && m !== null && (m as FakeExplainModel).kind === 'fake-explain'

const isEvaluationModel = (model: string) => model.startsWith('typesafe-ai/')

/**
 * The model reeval falls back to for explain and compare questions: `explain.model`, else
 * `judge` when it's a language model.
 */
export function fallbackModel(
  config: ResolvedConfig,
  judge: JudgeModel | undefined = config.judge.model,
): string | FakeExplainModel | undefined {
  const model = explainModelOf(config)
  if (model !== undefined) return model
  return typeof judge === 'string' && !isEvaluationModel(judge) ? judge : undefined
}

/** ` (the judge, typesafe-ai/jev-1.14.0, is an evaluation model: it scores yes/no questions and can't <task>)`, when it is one. */
function judgeAside(judge: JudgeModel | undefined, task: string): string {
  if (typeof judge !== 'string' && !isFakeJudge(judge)) return ''
  return ` (the judge, ${isFakeJudge(judge) ? 'a fake judge' : judge}, is an evaluation model: it scores yes/no questions and can't ${task})`
}

/** Which model explains: `explain.model`, else the judge's when it's a language model. */
export function analysisModelName(config: ResolvedConfig): string | FakeExplainModel {
  const model = fallbackModel(config)
  if (model !== undefined) return model
  throw new UsageError(
    `reeval explain needs a language model. Set explain: { model: 'google/gemini-3.8-flash' } in ${config.file}${judgeAside(config.judge.model, 'write an explanation')}, or run reeval explain --context to hand the digest to your own coding agent.`,
  )
}

/**
 * The plan's name for the model a question without its own is answered by; null when none.
 * `judge` is the run's judge model.
 */
export function questionModelLabel(
  config: ResolvedConfig,
  judge: JudgeModel | undefined = config.judge.model,
): string | null {
  const model = fallbackModel(config, judge)
  if (model === undefined) return null
  return isFake(model) ? 'fake' : model
}

/**
 * The model that answers a question: its own, else the fallback, with `judge` the run's judge
 * model. Throws a UsageError (exit 2) when that's missing or an evaluation model.
 */
export function questionModel(
  config: ResolvedConfig,
  question: { question: string; model?: string; across?: unknown },
  where: string,
  judge: JudgeModel | undefined = config.judge.model,
): string | FakeExplainModel {
  if (question.model !== undefined) return question.model
  const task = question.across !== undefined ? 'pick between two trials' : 'answer in words'
  const model = fallbackModel(config, judge)
  const fix = `give the question its own, { question: '…', model: 'google/gemini-3.8-flash' }, or set question: { model } on its group or eval`
  if (model === undefined) {
    throw new UsageError(
      `questions "${question.question}" (${where}) needs a language model to answer it. Set explain: { model: 'google/gemini-3.8-flash' } in ${config.file}${judgeAside(judge, task)}, or ${fix}.`,
    )
  }
  if (typeof model === 'string' && isEvaluationModel(model)) {
    throw new UsageError(
      `questions "${question.question}" (${where}) would be answered by explain.model in ${config.file}, "${model}", an evaluation model: it scores yes/no questions and can't ${task}. Use a language model, e.g. 'google/gemini-3.8-flash', or ${fix}.`,
    )
  }
  return model
}

/** Checks the model and its credentials before any work; throws a UsageError (exit 2). */
export function resolveAnalysisModel(config: ResolvedConfig): ResolvedAnalysisModel {
  const model = analysisModelName(config)
  if (isFake(model)) return { name: 'fake', route: 'fake', fake: model }
  if (isEvaluationModel(model)) {
    throw new UsageError(
      `explain.model in ${config.file} is "${model}", an evaluation model: it scores yes/no questions and can't write an explanation. Use a language model, e.g. 'google/gemini-3.8-flash'.`,
    )
  }
  const scope = gatewayScope(config)
  const gateway = resolveModelGateway(model, undefined, scope, 'explain.model')
  try {
    const route = judgeRoute(model, process.env, 'analysis model', gateway).kind
    return {
      name: model,
      route,
      ...(route === 'openrouter' ? { fallbacks: openRouterFallbacks(scope.gateways) } : {}),
      ...(route === 'vertex' ? { vertex: vertexSettingsIn(scope.gateways) } : {}),
    }
  } catch (error) {
    throw new UsageError(
      `${(error as Error).message} Or run reeval explain --context, which needs no key.`,
    )
  }
}

/**
 * A language model that answers `text`, through the AI SDK's own parsing, or throws `error`.
 * With `countTokens`, it reports a token per 4 characters of its prompt and its answer, so a
 * token budget applies to it as it would to a real model; otherwise it reports none.
 */
export function cannedModel(
  answer: { text: string } | { error: string },
  countTokens = false,
): LanguageModel {
  return {
    specificationVersion: 'v4',
    provider: 'fake',
    modelId: 'fake-analysis',
    supportedUrls: {},
    doGenerate: async (options) => {
      if ('error' in answer) throw new Error(answer.error)
      const input = countTokens ? Math.ceil(JSON.stringify(options.prompt).length / 4) : 0
      let output = countTokens ? Math.ceil(answer.text.length / 4) : 0
      let text = answer.text
      // Counting, it stops at maxOutputTokens as a provider does: the reply cut off mid-way.
      const cut =
        countTokens && options.maxOutputTokens !== undefined && output > options.maxOutputTokens
      if (cut) {
        output = options.maxOutputTokens as number
        text = text.slice(0, output * 4)
      }
      return {
        content: [{ type: 'text', text }],
        finishReason: cut
          ? { unified: 'length', raw: 'max_tokens' }
          : { unified: 'stop', raw: 'stop' },
        usage: {
          inputTokens: { total: input, noCache: input, cacheRead: 0, cacheWrite: 0 },
          outputTokens: { total: output, text: output, reasoning: 0 },
        },
        warnings: [],
        response: { modelId: 'fake-analysis' },
      }
    },
    doStream: async () => {
      throw new Error('the fake analysis model does not stream')
    },
  }
}

/** A language model that answers with the fake's output. */
function fakeModel(fake: FakeExplainModel, digest: Digest): LanguageModel {
  if (fake.output === undefined) {
    throw new Error('fakeExplain() has no output, so it has no explanation to return')
  }
  const output = typeof fake.output === 'function' ? fake.output(digest) : fake.output
  return cannedModel({ text: typeof output === 'string' ? output : JSON.stringify(output) })
}

async function languageModel(model: ResolvedAnalysisModel, digest: Digest): Promise<LanguageModel> {
  if (model.fake) return fakeModel(model.fake, digest)
  return providerModel(model)
}

/**
 * The provider's own model for a direct route, the AI Gateway's by name on vercel, OpenRouter's
 * on openrouter, or Vertex AI's on vertex.
 */
/** The gateway each resolved route calls through. */
const ON = { direct: 'direct', gateway: 'vercel', openrouter: 'openrouter' } as const

export async function providerModel(
  model: ResolvedAnalysisModel,
  what = 'analysis model',
): Promise<LanguageModel> {
  if (model.route === 'vertex') {
    return vertexLanguageModel(model.name, model.vertex ?? vertexSettings())
  }
  if (model.route === 'fake') return model.name
  const { route, call } = hostCall(model.name, process.env, what, ON[model.route])
  if (route.kind === 'gateway') return vercelLanguageModel(model.name, call)
  if (route.kind === 'openrouter') {
    return openRouterLanguageModel(model.name, !!model.fallbacks, call)
  }
  if (route.kind !== 'direct') return model.name
  const id = model.name.slice(route.provider.length + 1)
  switch (route.provider) {
    case 'anthropic':
      return (await import('@ai-sdk/anthropic')).createAnthropic(call)(id)
    case 'google':
      return (await import('@ai-sdk/google')).createGoogle(call)(id)
    case 'openai':
      return (await import('@ai-sdk/openai')).createOpenAI(call)(id)
    default:
      return model.name
  }
}

/** What a host model takes from its gateway's entry: OpenRouter's fallbacks, Vertex's project and regions. */
export type HostModelSettings = { fallbacks?: boolean; vertex?: VertexSettings }

/** The language model `name` is on `gateway`, checked for its key: what the judge's route says. */
export function hostModel(
  name: string,
  gateway: GatewayName | undefined,
  what: string,
  { fallbacks = false, vertex }: HostModelSettings = {},
): Promise<LanguageModel> {
  const route = judgeRoute(name, process.env, what, gateway).kind
  return providerModel(
    {
      name,
      route,
      ...(route === 'openrouter' ? { fallbacks } : {}),
      ...(route === 'vertex' && vertex ? { vertex } : {}),
    },
    what,
  )
}

export type ModelAnswer = {
  output: AnalysisOutput
  resolvedModel: string | null
  usage: { inputTokens: number | null; outputTokens: number | null }
  latencyMs: number
}

/**
 * A provider refusing `maxOutputTokens` above the model's own limit, e.g. "max_tokens is too large",
 * "The maximum tokens you requested exceeds the model limit of 8192".
 */
const OVER_CAP = /\bmax(?:imum)?[ _](?:output[ _])?tokens\b/i

/** The model stopped at `maxOutputTokens` before its analysis was whole; names the option in `file`. */
function cutOff(
  model: ResolvedAnalysisModel,
  maxOutputTokens: number,
  file: string,
  usage: LanguageModelUsage | undefined,
): UsageError {
  const reasoning = usage?.outputTokenDetails?.reasoningTokens
  return new UsageError(
    `The explain model, ${model.name}, stopped at explain.maxOutputTokens (${maxOutputTokens} tokens${reasoning ? `, ${reasoning} of them reasoning` : ''}) before its explanation was complete. Raise explain: { maxOutputTokens: ${maxOutputTokens * 2} } in ${file}.`,
  )
}

export async function callAnalysisModel(
  model: ResolvedAnalysisModel,
  digest: Digest,
  prompt: string,
  maxOutputTokens: number,
  file: string,
): Promise<ModelAnswer> {
  const started = Date.now()
  let result: Awaited<ReturnType<typeof generateText>>
  try {
    result = await generateText({
      model: await languageModel(model, digest),
      system: SYSTEM_PROMPT,
      prompt,
      output: Output.object({ schema: analysisSchema, name: 'analysis' }),
      maxOutputTokens,
      maxRetries: 3,
    })
  } catch (error) {
    if (NoObjectGeneratedError.isInstance(error) && error.finishReason === 'length') {
      throw cutOff(model, maxOutputTokens, file, error.usage)
    }
    if (error instanceof Error && OVER_CAP.test(error.message)) {
      throw new UsageError(
        `${error.message} The explain model, ${model.name}, was asked for up to ${maxOutputTokens} output tokens: set explain: { maxOutputTokens } in ${file} to at most its output limit.`,
      )
    }
    throw error
  }
  let output: AnalysisOutput
  try {
    output = result.output as AnalysisOutput
  } catch (error) {
    // A reply that is all reasoning has no text to parse, so the SDK leaves it without an output.
    if (NoOutputGeneratedError.isInstance(error) && result.finishReason === 'length') {
      throw cutOff(model, maxOutputTokens, file, result.usage)
    }
    throw error
  }
  return {
    output,
    resolvedModel: result.response?.modelId ?? null,
    usage: {
      inputTokens: result.usage?.inputTokens ?? null,
      outputTokens: result.usage?.outputTokens ?? null,
    },
    latencyMs: Date.now() - started,
  }
}
