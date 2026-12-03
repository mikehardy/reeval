import { defineConfig, defineSuite } from 'reeval'
import { fakeAgent } from 'reeval/agent'

export default defineConfig({
  agents: [fakeAgent({ id: 'a' }), fakeAgent({ id: 'b' })],
  // A language-model judge answers the questions that name no model of their own.
  ...(process.env.REEVAL_TEST_JUDGED === '1'
    ? { judge: { model: 'google/gemini-3.8-flash' } }
    : {}),
  suites: [
    defineSuite('off', { compare: false }),
    defineSuite('one', { agents: ['a'] }),
    defineSuite('one-off', { agents: ['a'], compare: false }),
  ],
})
