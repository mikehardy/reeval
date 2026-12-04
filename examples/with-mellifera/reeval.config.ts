import { defineConfig, defineEnvironment, defineSuite } from 'reeval'
import { fakeAgent, pi } from 'reeval/agent'
import { openrouter } from 'reeval/gateway'
import { mellifera } from 'reeval/internal/mellifera'
import { fakeSandbox } from 'reeval/sandbox'

/** Cheapest current tool-capable OpenRouter model pi accepts. */
const MODEL = 'google/gemini-2.5-flash-lite'

const KINDS = ['macos-self-hosted', 'linux-self-hosted', 'linux-nested-virt-self-hosted'] as const

const piOpenRouter = pi({ model: MODEL })

export default defineConfig(({ hostEnv, suite }) => {
  // An mlf1 MELLIFERA_API_KEY carries the core origin and CA pins; known hosts and the requester
  // key are fetched or generated into the host cache when unset. Suites exist once the key is set.
  const melliferaReady = Boolean(hostEnv.MELLIFERA_API_KEY?.trim())
  const kind = KINDS.find((k) => suite === k || suite === `heartbeat-${k}`)
  const heartbeat = Boolean(kind && suite?.startsWith('heartbeat-'))

  const suites = melliferaReady
    ? KINDS.flatMap((k) => [
        defineSuite(k, { tags: ['demo'], trials: 6 }),
        defineSuite(`heartbeat-${k}`, { tags: ['heartbeat'], trials: 1 }),
      ])
    : []

  return {
    include: ['*.eval.ts'],
    // A scripted reply so the fake run needs no key, Docker, or sleep.
    agents:
      melliferaReady && kind
        ? piOpenRouter
        : fakeAgent({
            text: `My model name is ${MODEL}.`,
          }),
    sandbox: melliferaReady && kind ? mellifera({ kind }) : fakeSandbox(),
    ...(melliferaReady && kind
      ? {
          egress: 'allow-all' as const,
          gateway: [openrouter()],
        }
      : {}),
    ...(heartbeat && kind
      ? {
          environment: defineEnvironment(kind, {
            sandbox: mellifera({ kind }),
            egress: 'allow-all',
            setup: ['sleep 240'],
          }),
        }
      : {}),
    suites,
  }
})
