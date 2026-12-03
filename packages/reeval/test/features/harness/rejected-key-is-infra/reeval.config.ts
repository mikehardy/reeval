import { allPass, defineConfig } from 'reeval'
import { fakeAgent } from 'reeval/agent'

// REEVAL_FIXTURE_SANDBOX picks the tier: the fake sandbox (F) by default, or docker (D).
// The first turn fails as a provider error would; the second as the API rejecting the key would.
export default defineConfig({
  gate: allPass(),
  agents: fakeAgent({
    script: [[{ error: '503 Service Unavailable: overloaded' }], [{ refuseKey: 'FAKE_API_KEY' }]],
  }),
})
