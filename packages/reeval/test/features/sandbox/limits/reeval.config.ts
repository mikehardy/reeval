import { allPass, defineConfig } from 'reeval'
import { fakeAgent } from 'reeval/agent'

// Docker only: the fake sandbox has no limits to set.
export default defineConfig({
  gate: allPass(),
  agents: fakeAgent(),
})
