import { allPass, defineConfig } from 'reeval'
import { fakeAgent } from 'reeval/agent'
import { fakeExplain } from 'reeval/judge'

// REEVAL_FIXTURE_SANDBOX picks the tier: the fake sandbox (F) by default, or docker (D).
// The answer reports what the trial's question was shown as its text, for the record check.
export default defineConfig({
  gate: allPass(),
  agents: fakeAgent({ files: { 'out.txt': 'hi\n' }, text: 'REPLY-MARK' }),
  explain: {
    model: fakeExplain({
      answer: (q) => ({
        choice: 'yes',
        text: JSON.stringify({
          keys: Object.keys(q.trial).sort(),
          choices: q.choices,
          task: q.prompt.includes('<task>'),
          reply: q.prompt.includes('REPLY-MARK'),
        }),
      }),
    }),
  },
})
