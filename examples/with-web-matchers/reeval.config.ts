import { defineConfig } from 'reeval'
import { realAgent } from '../agents.ts'

export default defineConfig({
  include: ['*.eval.ts'],
  // The fake agent makes no web calls, so this example runs Claude Code unless REEVAL_AGENT names
  // another agent.
  ...realAgent(process.env.REEVAL_AGENT || 'claude-code'),
})
