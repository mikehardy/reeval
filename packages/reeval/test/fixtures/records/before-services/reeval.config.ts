import { defineConfig, defineEnvironment } from 'reeval'
import { fakeAgent } from 'reeval/agent'
import { fakeExplain } from 'reeval/judge'
import { fakeSandbox } from 'reeval/sandbox'

// A record corpus entry (before evals[].trials[].services), recorded by reeval 0.32.0 at 3fad599ef.
// Don't re-record it: test/corpus.test.ts reads it to prove this shape still loads.
export default defineConfig({
  agents: fakeAgent(),
  environment: defineEnvironment('fake', { sandbox: fakeSandbox() }),
  explain: {
    model: fakeExplain({
      output: () => ({
        tldr: 'corpus',
        whatHappened: [],
        results: [],
        why: [],
        anomalies: [],
        actions: [],
        confidence: { overall: 'low', why: 'corpus' },
      }),
    }),
  },
})
