import { allPass, defineConfig } from 'reeval'
import { fakeAgent } from 'reeval/agent'
import { fakeJudge } from 'reeval/judge'

// REEVAL_FIXTURE_SANDBOX picks the tier: the fake sandbox (F) by default, or docker (D).
export default defineConfig({
  gate: allPass(),
  // As the agent: print the secret it was given.
  agents: fakeAgent({ script: [[{ exec: 'printenv AGENT_TOKEN' }]] }),
  judge: { model: fakeJudge({ score: 1 }) },
})
