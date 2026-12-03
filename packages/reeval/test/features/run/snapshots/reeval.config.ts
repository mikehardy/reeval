import { allPass, defineConfig } from 'reeval'
import { fakeAgent } from 'reeval/agent'
import { snapshots } from './evals/env.ts'

export default defineConfig({
  gate: allPass(),
  agents: fakeAgent({ files: { 'app/built.js': 'export const built = true\n' } }),
  environment: snapshots,
})
