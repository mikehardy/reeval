import { allPass, defineConfig } from 'reeval'
import { fakeAgent } from 'reeval/agent'

// The fake sandbox only: what the eval code reads doesn't depend on the sandbox.
// REEVAL_SECRETS_FILE holds API_KEY in the sandbox mode.
export default defineConfig({
  gate: allPass(),
  agents: fakeAgent({ script: [[{ exec: 'true' }]] }),
})
