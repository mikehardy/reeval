import { defineConfig, defineSuite } from 'reeval'
import { fakeAgent, pi } from 'reeval/agent'
import { openrouter } from 'reeval/gateway'
import { mellifera } from 'reeval/internal/mellifera'
import { fakeSandbox } from 'reeval/sandbox'

/** OpenRouter model pi accepts for this smoke. */
const MODEL = 'google/gemini-2.5-flash-lite'

export default defineConfig(({ hostEnv, suite }) => {
  // Without a key, the fake agent and sandbox keep `pnpm eval` key-free.
  if (!hostEnv.MELLIFERA_API_KEY?.trim()) {
    return {
      include: ['*.eval.ts'],
      agents: fakeAgent({ text: `My model name is ${MODEL}.` }),
      sandbox: fakeSandbox(),
    }
  }

  // An mlf1 key carries the core origin and CA pins; known hosts and the requester key land in
  // the host cache when unset. With no suite, the sandbox is linux-self-hosted, so plain
  // `reeval doctor --online` probes Mellifera.
  const kind = suite === 'macos-self-hosted' ? 'macos-self-hosted' : 'linux-self-hosted'

  return {
    include: ['*.eval.ts'],
    agents: pi({ model: MODEL }),
    sandbox: mellifera({ kind, maxConcurrent: 32 }),
    egress: 'allow-all',
    gateway: [openrouter()],
    suites: [
      defineSuite('linux-self-hosted', { trials: 1 }),
      defineSuite('macos-self-hosted', { trials: 1 }),
    ],
  }
})
