import { allPass, defineConfig } from 'reeval'
import { fakeAgent } from 'reeval/agent'
import { resume } from './evals/env.ts'

export default defineConfig({
  gate: allPass(),
  agents: fakeAgent({}),
  environment: resume,
})
