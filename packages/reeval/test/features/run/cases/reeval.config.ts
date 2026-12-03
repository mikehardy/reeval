import { allPass, defineConfig } from 'reeval'
import { fakeAgent } from 'reeval/agent'
import { cases } from './evals/env.ts'

export default defineConfig({
  gate: allPass(),
  agents: fakeAgent({}),
  environment: cases,
})
