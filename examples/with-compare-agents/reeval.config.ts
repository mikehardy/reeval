import { defineConfig } from 'reeval'
import { realAgent } from '../agents.ts'

// No fake agent: the eval names its own real agents, which run in Docker.
export default defineConfig({
  include: ['*.eval.ts'],
  question: { model: 'anthropic/claude-sonnet-5' },
  // Real agents: `REEVAL_AGENT=claude-code pnpm eval`, or any other in ../agents.ts.
  ...realAgent(),
})
