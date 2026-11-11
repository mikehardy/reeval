import { defineConfig, defineEnvironment } from 'reeval'
import { openrouter } from 'reeval/gateway'
import { fakeHarness, pi } from 'reeval/harness'
import { fakeSandbox } from 'reeval/sandbox'
import { mellifera } from 'reeval/sandbox/mellifera'
import { profiles } from '../profiles.ts'

/** Cheapest current tool-capable OpenRouter model pi accepts (RM-D22). */
const MODEL = 'google/gemini-2.5-flash-lite'

const KINDS = ['macos-self-hosted', 'linux-self-hosted', 'linux-nested-virt-self-hosted'] as const

const piOpenRouter = pi({ model: MODEL })

export default defineConfig(({ hostEnv }) => {
  // An mlf1 MELLIFERA_API_KEY carries the core origin and CA pins; known hosts and the requester
  // key are fetched or generated into the host cache when unset. Profiles exist once the key is set.
  const melliferaReady = Boolean(hostEnv.MELLIFERA_API_KEY?.trim())

  const melliferaProfiles = melliferaReady
    ? Object.fromEntries(
        KINDS.flatMap((size) => [
          [
            size,
            {
              tags: ['demo'],
              defaults: {
                harnesses: piOpenRouter,
                sandbox: mellifera({ size }),
                egress: 'allow-all' as const,
                runs: 6,
              },
              gateway: [openrouter()],
            },
          ],
          [
            `heartbeat-${size}`,
            {
              tags: ['heartbeat'],
              defaults: {
                harnesses: piOpenRouter,
                environments: defineEnvironment(size, {
                  sandbox: mellifera({ size }),
                  egress: 'allow-all',
                  setup: ['sleep 240'],
                }),
                runs: 1,
              },
              gateway: [openrouter()],
            },
          ],
        ]),
      )
    : {}

  return {
    include: ['*.eval.ts'],
    // A scripted reply so the fake run needs no key, Docker, or sleep.
    harnesses: fakeHarness({
      text: `My model name is ${MODEL}.`,
    }),
    sandbox: fakeSandbox(),
    profiles: {
      ...profiles,
      ...melliferaProfiles,
    },
  }
})
