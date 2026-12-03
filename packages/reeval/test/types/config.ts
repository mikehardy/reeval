// Compile-time checks of `defineConfig` and `defineSuite`, run by `pnpm typecheck`: a key the
// config or suite doesn't have is a type error, so a renamed or misspelled option fails `tsc` as
// well as `reeval run`. An unused `@ts-expect-error` fails the build too.

import { fakeAgent } from '../../src/agent.ts'
import {
  allPass,
  defineConfig,
  defineEnvironment,
  defineEval,
  defineSuite,
  minLift,
  passRate,
  type Secret,
  type SecretRef,
} from '../../src/index.ts'
import { type BoatApiKey, createBoat } from '../../src/provider-boat.ts'
import { createDaytona, type DaytonaApiKey } from '../../src/provider-daytona.ts'
import { createVercel, type VercelToken } from '../../src/provider-vercel.ts'
import { fakeSandbox } from '../../src/sandbox.ts'

const app = defineEnvironment('app', {})
const skilled = app.extend('skilled', { env: { SKILL: '1' } })

const smoke = defineSuite('smoke', {
  tags: ['smoke'],
  maxTrials: 1,
  gate: allPass(),
  history: false,
})

const config = defineConfig({
  agents: fakeAgent(),
  environment: app,
  suites: [smoke],
  defaultSuite: { local: 'smoke', ci: 'smoke' },
})
const suites: readonly object[] | undefined = config.suites
void suites
defineConfig(({ secret }) => ({ env: { KEY: secret.fromEnv('KEY') }, environment: [app] }))

// Valid gates on defineEval: minLift allowed with compare, passRate/allPass allowed anywhere.
defineEval({ gate: [allPass(), passRate(0.8)], task: async () => {} })
defineEval({
  compare: { baseline: app, variants: [skilled] },
  gate: [allPass(), minLift(0.2)],
  task: async () => {},
})
defineEval({
  compare: { baseline: app, variants: [skilled] },
  gate: minLift(0.2),
  task: async () => {},
})

// Each sits beside a key the config has, as in a real config: a lone unknown key is refused
// anyway, since every key is optional.
// @ts-expect-error harnesses is agents
defineConfig({ harnesses: fakeAgent(), trials: 1 })
// @ts-expect-error agent is agents
defineConfig({ agent: fakeAgent(), trials: 1 })
// @ts-expect-error environments is environment
defineConfig({ environments: app, trials: 1 })
// @ts-expect-error profiles is replaced by suites
defineConfig({ profiles: { smoke: {} }, trials: 1 })
// @ts-expect-error defaultProfile is replaced by defaultSuite
defineConfig({ defaultProfile: 'smoke', trials: 1 })
// @ts-expect-error a misspelled key
defineConfig({ agnets: fakeAgent(), trials: 1 })
// @ts-expect-error the callback's config is checked too
defineConfig(() => ({ harnesses: fakeAgent(), trials: 1 }))

// Suites are evaluation subsets/policies only — infrastructure keys are refused.
defineSuite('narrow-agents', { agents: ['fake'] })
// @ts-expect-error sandbox is not allowed in a suite
defineSuite('bad-sandbox', { sandbox: fakeSandbox() })
// @ts-expect-error environment is not allowed in a suite
defineSuite('bad-env', { environment: app })
// @ts-expect-error concurrency is not allowed in a suite
defineSuite('bad-concurrency', { concurrency: 2 })
// @ts-expect-error provider is not allowed in a suite
defineSuite('bad-provider', { provider: {} })

// minLift requires compare
// @ts-expect-error minLift needs compare
defineEval({ gate: minLift(0.2), task: async () => {} })
// @ts-expect-error minLift in a gate array needs compare
defineEval({ gate: [allPass(), minLift(0.2)], task: async () => {} })

// secret.fromEnv('VAR') is assignable to BoatApiKey, DaytonaApiKey, VercelToken, SecretRef, and Secret.
defineConfig(({ secret }) => {
  const boatKey: BoatApiKey = secret.fromEnv('TEAM_BOAT_API_KEY')
  const daytonaKey: DaytonaApiKey = secret.fromEnv('TEAM_DAYTONA_API_KEY')
  const vercelToken: VercelToken = secret.fromEnv('TEAM_VERCEL_TOKEN')
  const ref: SecretRef = secret.fromEnv('PLAIN_VAR')
  const asSecret: Secret = secret.fromEnv('PLAIN_VAR')
  const brokered: Secret = secret.fromEnv('BROKERED_KEY', { hosts: ['api.example.com'] })
  void [boatKey, daytonaKey, vercelToken, ref, asSecret, brokered]

  // @ts-expect-error sandbox secret options are not allowed on BoatApiKey
  createBoat({ apiKey: secret.fromEnv('TEAM_BOAT_API_KEY', { hosts: ['api.example.com'] }) })
  // @ts-expect-error optional is not allowed on DaytonaApiKey
  createDaytona({ apiKey: secret.fromEnv('TEAM_DAYTONA_API_KEY', { optional: true }) })
  // @ts-expect-error to is not allowed on VercelToken
  createVercel({ token: secret.fromEnv('TEAM_VERCEL_TOKEN', { to: 'graders' }) })
  // @ts-expect-error bare secret() has no host variable name
  createBoat({ apiKey: secret() })
  // @ts-expect-error raw string key is refused
  createBoat({ apiKey: 'boat_live_key' })
  // @ts-expect-error raw string key is refused
  createDaytona({ apiKey: 'dtn_live_key' })
  // @ts-expect-error raw string token is refused
  createVercel({ token: 'vrc_live_token' })

  return {
    provider: createBoat({ apiKey: secret.fromEnv('TEAM_BOAT_API_KEY') })(),
    env: {
      PLAIN: secret.fromEnv('PLAIN_VAR'),
      BROKERED: secret.fromEnv('BROKERED_KEY', { hosts: ['api.example.com'] }),
    },
  }
})
defineConfig(({ secret }) => ({
  provider: createDaytona({ apiKey: secret.fromEnv('TEAM_DAYTONA_API_KEY') })(),
}))
defineConfig(({ secret }) => ({
  provider: createVercel({ token: secret.fromEnv('TEAM_VERCEL_TOKEN') })(),
}))
