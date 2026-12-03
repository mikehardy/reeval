import { defineConfig, defineEnvironment } from 'reeval'
import { fakeAgent } from 'reeval/agent'
import { fakeExplain } from 'reeval/judge'
import { fakeSandbox } from 'reeval/sandbox'

// A record corpus entry (v1.0 clean-break baseline), recorded by reeval 0.31.0 at dcb68e1f6.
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
