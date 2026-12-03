import { defineConfig } from 'reeval'
import { cursor, fakeAgent } from 'reeval/agent'
import { fakeJudge } from 'reeval/judge'

// The oracle and canary modes swap the harness and judge only, so each eval keeps its own sandbox.
export default defineConfig(({ hostEnv }) => {
  if (hostEnv.REEVAL_ORACLE_MODE === 'oracle') {
    return {
      agents: fakeAgent({ id: 'oracle', files: { 'greet.js': 'export const greet = 1\n' } }),
      judge: { model: fakeJudge({ score: 0.95 }) },
    }
  }
  if (hostEnv.REEVAL_ORACLE_MODE === 'canary') {
    return {
      agents: fakeAgent({ id: 'canary', files: { 'greet.test.js': '' } }),
      judge: { model: fakeJudge({ score: 0.1 }) },
    }
  }
  return {
    agents: cursor({ model: 'composer-2.5' }),
  }
})
