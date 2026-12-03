import { defineConfig, defineSuite } from 'reeval'
import { fakeAgent } from 'reeval/agent'

export default defineConfig({
  agents: [fakeAgent({ id: 'a' }), fakeAgent({ id: 'b' })],
  budget: { trials: 20 },
  suites: [
    // A maxTrials below the best-of makes it a fixed count.
    defineSuite('pr', { maxTrials: 1 }),
    defineSuite('nightly', { trials: { bestOf: 7 } }),
  ],
})
