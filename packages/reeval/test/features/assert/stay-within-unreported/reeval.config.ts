import { allPass, defineConfig } from 'reeval'
import { fakeAgent } from 'reeval/agent'

// The fake agent reports no usage, so a tokens limit can't be checked either way.
export default defineConfig({
  gate: allPass(),
  agents: fakeAgent({ tools: [{ tool: 'bash', input: { command: 'ls' }, output: '' }] }),
})
