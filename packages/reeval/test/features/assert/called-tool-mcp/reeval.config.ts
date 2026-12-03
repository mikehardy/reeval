import { allPass, defineConfig } from 'reeval'
import { fakeAgent } from 'reeval/agent'

// REEVAL_FIXTURE_SANDBOX picks the tier: the fake sandbox (F) by default, or docker (D).
export default defineConfig({
  gate: allPass(),
  agents: fakeAgent({
    tools: [{ tool: 'mcp__stamp__house_stamp', input: {}, output: 'STAMP-7Q' }],
  }),
})
