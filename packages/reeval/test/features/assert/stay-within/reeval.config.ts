import { allPass, defineConfig } from 'reeval'
import { fakeAgent } from 'reeval/agent'

// REEVAL_FIXTURE_SANDBOX picks the tier: the fake sandbox (F) by default, or docker (D).
export default defineConfig({
  gate: allPass(),
  agents: fakeAgent({
    usage: { input: 1000, output: 200, cacheRead: 0, cacheWrite: 0, reasoning: null },
    tools: [
      { tool: 'bash', input: { command: 'ls' }, output: '' },
      { tool: 'bash', input: { command: 'pwd' }, output: '/' },
    ],
  }),
})
