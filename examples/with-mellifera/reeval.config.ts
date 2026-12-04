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

  // With no suite, linux-self-hosted so plain `reeval doctor --online` probes Mellifera.
  // Suites name the Mellifera pool kinds (fleet labels): macos and nested-virt are the unlocks.
  const kind =
    suite === 'macos-self-hosted' || suite === 'linux-nested-virt-self-hosted'
      ? suite
      : 'linux-self-hosted'

  return {
    include: ['*.eval.ts'],
    agents: pi({ model: MODEL }),
    sandbox: mellifera({ kind, maxConcurrent: 32 }),
    egress: 'allow-all',
    gateway: [openrouter()],
    suites: [
      defineSuite('linux-self-hosted', { trials: 1 }),
      defineSuite('macos-self-hosted', { trials: 1 }),
      defineSuite('linux-nested-virt-self-hosted', { trials: 1 }),
    ],
  }
})
