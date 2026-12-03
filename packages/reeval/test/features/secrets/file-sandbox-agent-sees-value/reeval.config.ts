import { allPass, defineConfig } from 'reeval'
import { fakeAgent } from 'reeval/agent'

// REEVAL_FIXTURE_SANDBOX picks the tier: the fake sandbox (F) by default, or docker (D).
// REEVAL_SECRETS_FILE holds API_KEY in the sandbox mode.
export default defineConfig({
  gate: allPass(),
  // As the agent: print the secret.
  agents: fakeAgent({ script: [[{ exec: 'printenv API_KEY' }]] }),
})
