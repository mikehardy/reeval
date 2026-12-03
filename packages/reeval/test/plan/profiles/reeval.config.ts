import { defineConfig, defineSuite } from 'reeval'
import { fakeAgent } from 'reeval/agent'
import { fakeSandbox } from 'reeval/sandbox'

export default defineConfig({
  agents: fakeAgent({ id: 'a' }),
  sandbox: fakeSandbox(),
  defaultSuite: { ci: 'pr' },
  suites: [
    defineSuite('pr', {
      maxTrials: 1,
      compare: false,
      agents: ['a'],
      budget: { trials: 5 },
      tags: ['!nightly-only'],
    }),
    defineSuite('nightly', {
      trials: 3,
      agents: [fakeAgent({ id: 'a' }), fakeAgent({ id: 'b' })],
    }),
  ],
})
