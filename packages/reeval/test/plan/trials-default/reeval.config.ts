import { defineConfig, defineSuite } from 'reeval'
import { fakeAgent } from 'reeval/agent'

export default defineConfig({
  agents: fakeAgent({ id: 'a' }),
  suites: [
    defineSuite('pr', { maxTrials: 1 }),
    defineSuite('off', { compare: false }),
    defineSuite('two', { trials: 2 }),
  ],
})
