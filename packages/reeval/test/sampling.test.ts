// reeval's own model calls leave sampling to the provider: Anthropic's API refuses `temperature`,
// `top_p` and `top_k` on newer models. Each call here goes through Vercel AI Gateway.
import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, test } from 'node:test'
import { callAnalysisModel, type ResolvedAnalysisModel } from '../src/explain/model.ts'
import type { EvalEntry } from '../src/history/types.ts'
import { decideWithModel } from '../src/judge/model.ts'
import { LocalEvalQuerySource } from '../src/questions/local-source.ts'
import { runFreeformQuestion } from '../src/questions/runner.ts'

const MODEL = 'anthropic/claude-sonnet-5.5'
const SAMPLING = ['temperature', 'topP', 'topK', 'top_p', 'top_k']

describe('sampling parameters on anthropic/* models', () => {
  const realFetch = globalThis.fetch
  const env = { ...process.env }
  let bodies: Array<Record<string, unknown>> = []

  beforeEach(() => {
    bodies = []
    process.env.AI_GATEWAY_API_KEY = 'gw-test'
    delete process.env.GOOGLE_GENERATIVE_AI_API_KEY
    delete process.env.TYPESAFE_AI_API_KEY
    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      if (typeof init?.body === 'string') bodies.push(JSON.parse(init.body))
      return new Response(
        JSON.stringify({ error: { message: 'stubbed', type: 'invalid_request' } }),
        {
          status: 400,
          headers: { 'content-type': 'application/json' },
        },
      )
    }) as typeof fetch
  })

  afterEach(() => {
    globalThis.fetch = realFetch
    process.env = { ...env }
  })

  const assertNoSampling = (call: string) => {
    assert.ok(bodies.length > 0, `${call} sent a request`)
    for (const body of bodies) {
      for (const key of SAMPLING) assert.equal(key in body, false, `${call} sent ${key}`)
    }
  }

  const gateway: ResolvedAnalysisModel = { name: MODEL, route: 'gateway' }

  test('reeval explain', async () => {
    await assert.rejects(callAnalysisModel(gateway, {} as never, 'go', 100, 'reeval.config.ts'))
    assertNoSampling('analysis')
  })

  test('eval-level questions', async () => {
    const evalEntry = {
      key: 'e',
      id: 'e',
      name: 'e',
      slug: 'e',
      file: 'evals/e.eval.ts',
      outcome: 'pass',
      cells: [
        {
          key: 'cursor/base/docker',
          slug: 'cursor-base-docker',
          agent: { id: 'cursor:composer-2.5', harness: 'cursor', model: 'composer-2.5' },
          harness: 'cursor:composer-2.5',
          environment: 'base',
          sandbox: 'docker',
          role: 'single',
          gated: false,
          outcome: 'pass',
          trials: { total: 1, pass: 1, fail: 0, infraError: 0, skipped: 0 },
          fingerprint: 'f',
        },
      ],
      trials: [
        {
          id: 'cursor/base/docker#1',
          key: 'cursor/base/docker#1',
          cell: 'cursor/base/docker',
          n: 1,
          outcome: 'pass',
          durationMs: 100,
          turns: [{ n: 1, prompt: 'go', text: 'done', status: 'ok', durationMs: 50 }],
          checks: [],
          grades: [],
          finalState: { files: {}, artifacts: [], changedFiles: [] },
        },
      ],
    } as unknown as EvalEntry
    const source = LocalEvalQuerySource.fromAssembled(evalEntry, {
      artifacts: new Map(),
      moves: new Map(),
      copies: new Map(),
    })
    const { answer } = await runFreeformQuestion({
      evalEntry,
      source,
      question: 'Which approach was cleaner?',
      model: MODEL,
      gateway: 'vercel',
      maxOutputTokens: 100,
    })
    assert.ok(answer.error, 'the stubbed call failed')
    assertNoSampling('eval-level question')
  })

  test('the judge', async () => {
    await assert.rejects(
      decideWithModel(
        MODEL,
        'Is it done?',
        undefined,
        { messages: [] } as never,
        undefined,
        AbortSignal.timeout(10_000),
        'vercel',
      ),
    )
    assertNoSampling('judge')
  })
})
