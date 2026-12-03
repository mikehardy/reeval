import { experimental_decide as decide } from 'ai'
import { debugTrace } from '../debug/trial.ts'
import { openRouterBilling, openRouterDecisionModel } from '../gateway/openrouter-models.ts'
import { vercelDecisionModel } from '../gateway/vercel-models.ts'
import { type VertexSettings, vertexDecisionModel, vertexSettings } from '../gateway/vertex.ts'
import type { GatewayName, JudgeModel, JudgeOptions, TokenUsage } from '../types.ts'
import { tokenUsage } from '../usage.ts'
import {
  DIRECT_PROVIDERS,
  hostCall,
  type JudgeState,
  OPENROUTER_JUDGE_MODEL,
  RECOMMENDED_JUDGE_MODEL,
} from './index.ts'

type DecisionModel = Parameters<typeof decide>[0]['model']

/**
 * See `judgeRoute`: the provider's own package on direct, the AI Gateway on vercel, OpenRouter's
 * Decisions API on openrouter, Vertex AI on vertex.
 */
export async function resolveModel(
  model: Exclude<JudgeModel, { kind: 'fake-judge' }> | DecisionModel,
  gateway: GatewayName | undefined,
  fallbacks: boolean,
  vertex: VertexSettings | undefined,
  what = 'judge model',
): Promise<DecisionModel> {
  if (typeof model !== 'string') return model as DecisionModel
  const { route, call } = hostCall(model, process.env, what, gateway)
  if (route.kind === 'gateway') return vercelDecisionModel(model, call)
  if (route.kind === 'openrouter') return openRouterDecisionModel(model, fallbacks, call)
  if (route.kind === 'vertex') return vertexDecisionModel(model, vertex ?? vertexSettings())
  const id = model.slice(route.provider.length + 1)
  switch (route.provider) {
    case 'anthropic':
      return (await import('@ai-sdk/anthropic')).createAnthropic(call).decisionModel(id)
    case 'google':
      return (await import('@ai-sdk/google')).createGoogle(call).decisionModel(id)
    case 'openai':
      return (await import('@ai-sdk/openai')).createOpenAI(call).decisionModel(id)
    default:
      return (await import('@ai-sdk/typesafe-ai')).createTypeSafeAi(call).decisionModel(id)
  }
}

/** The decision model reeval's `openai/*` judges call on OpenAI's Decisions API. */
const OPENAI_DECISION_MODEL = 'gpt-6-luna'

type ApiError = {
  message?: string
  statusCode?: number
  data?: { error?: { code?: string | number | null; status?: string } }
}

type DirectDecisionProvider = {
  model: string
  name: string
  label: string
  isModelRefusal: (e: ApiError) => boolean
}

/** Direct providers whose `decisionModel()` calls a native Decisions API, not a language model. */
const DIRECT_DECISION_PROVIDERS: Partial<Record<string, DirectDecisionProvider>> = {
  openai: {
    model: OPENAI_DECISION_MODEL,
    name: 'OpenAI',
    label: "OpenAI's Decisions API",
    isModelRefusal: (e) => e.data?.error?.code === 'model_not_found',
  },
  google: {
    model: 'gemini-decision-1',
    name: 'Google',
    label: "Google's Decisions API",
    isModelRefusal: (e) =>
      e.statusCode === 404 ||
      e.data?.error?.status === 'NOT_FOUND' ||
      (e.data?.error?.status === 'INVALID_ARGUMENT' && /\bmodel\b/i.test(e.message ?? '')),
  },
}

/**
 * reeval's sentence when the judge's route answers only decision models and `model` isn't one:
 * Vercel AI Gateway and OpenRouter refuse a language model as a judge, and OpenAI's and Google's
 * Decisions APIs answer only their decision models. Undefined for any other error.
 */
function judgeModelRefusal(
  model: string,
  gateway: GatewayName | undefined,
  error: unknown,
): string | undefined {
  const e = error as ApiError
  const provider = model.slice(0, model.indexOf('/'))
  if (
    gateway === 'openrouter' &&
    (/not a decision model/i.test(e?.message ?? '') || e?.statusCode === 404)
  ) {
    return `the judge model "${model}" isn't a decision model OpenRouter answers on its Decisions API (OpenRouter said: ${e.message}). Use a decision model on openrouter(), such as '${OPENROUTER_JUDGE_MODEL}'.`
  }
  if (gateway === 'vercel' && /is a language model, not a decision model/.test(e?.message ?? '')) {
    const direct = DIRECT_PROVIDERS[provider]
    const decision = DIRECT_DECISION_PROVIDERS[provider]
    const instead = decision
      ? `, or '${provider}/${decision.model}' pinned to direct() with judge: { gateway: 'direct' } on ${direct?.key}`
      : direct
        ? `, or pin this one to direct() with judge: { gateway: 'direct' } to call it on ${direct.key}`
        : ''
    return `the judge model "${model}" is a language model, and Vercel AI Gateway judges only with decision models. Use a decision model on vercel(), such as '${RECOMMENDED_JUDGE_MODEL}' or 'openai/${OPENAI_DECISION_MODEL}-decisions'${instead}.`
  }
  const id = model.slice(provider.length + 1)
  const decision = DIRECT_DECISION_PROVIDERS[provider]
  if (
    (gateway ?? 'direct') === 'direct' &&
    decision &&
    id !== decision.model &&
    decision.isModelRefusal(e)
  ) {
    return `the judge model "${model}" isn't a decision model: reeval's ${provider}/* judges call ${decision.label}, which answers with '${decision.model}' (${decision.name} said: ${e.message}). Use '${provider}/${decision.model}'.`
  }
  return undefined
}

/**
 * Asks `question` of the model: yes or no, or with `answers`, one of them. `probability` is the
 * model's for yes, or for the answer it chose.
 */
export async function decideWithModel(
  model: Exclude<JudgeModel, { kind: 'fake-judge' }>,
  question: string,
  answers: readonly string[] | undefined,
  state: JudgeState,
  providerOptions: JudgeOptions['providerOptions'],
  signal: AbortSignal,
  gateway?: GatewayName,
  fallbacks = false,
  vertex?: VertexSettings,
): Promise<{
  answer: boolean | string
  probability: number | undefined
  resolvedModel: string | undefined
  upstream?: string
  costUsd?: number
  usage: TokenUsage | null
}> {
  const resolved = await resolveModel(model, gateway, fallbacks, vertex)
  const result = await decide({
    model: resolved,
    state,
    questions: {
      answer: answers
        ? {
            type: 'choice',
            instructions: question,
            criteria: Object.fromEntries(answers.map((a) => [a, a])),
          }
        : { type: 'boolean', instructions: question },
    },
    providerOptions,
    abortSignal: signal,
    // reeval retries itself, with longer backoff, and records each retry with the verdict.
    maxRetries: 0,
  }).catch((error: unknown) => {
    const refusal = typeof model === 'string' && judgeModelRefusal(model, gateway, error)
    throw refusal ? new Error(refusal, { cause: error }) : error
  })
  const { usage, warnings, response, providerMetadata } = result
  debugTrace(
    'judge',
    'provider-response',
    { answers: result.answers, usage, warnings, response, providerMetadata },
    'judge provider response',
  )
  const answer = result.answers.answer
  return {
    ...(answer.type === 'choice'
      ? { answer: answer.choice, probability: answer.probabilities?.[answer.choice] }
      : { answer: answer.probability >= 0.5, probability: answer.probability }),
    resolvedModel: result.response?.modelId,
    usage: usage ? tokenUsage(usage) : null,
    ...(gateway === 'openrouter' ? openRouterBilling(providerMetadata) : {}),
  }
}
