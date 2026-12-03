import { allPass, defineConfig } from 'reeval'
import { fakeAgent } from 'reeval/agent'
import { fakeExplain } from 'reeval/judge'

// REEVAL_FIXTURE_SANDBOX picks the tier: the fake sandbox (F) by default, or docker (D).
export default defineConfig({
  gate: allPass(),
  agents: fakeAgent({ files: { 'out.txt': 'hi\n' }, text: 'REPLY-MARK' }),
  explain: {
    model: fakeExplain({
      answer: ({ context }) => ({
        answer: JSON.stringify({
          evalName: context.evalName,
          trials: context.trials.map((t) => ({ id: t.trialId, outcome: t.outcome })),
        }),
        citations: context.trials[0] ? [{ trialId: context.trials[0].trialId }] : [],
      }),
    }),
  },
})
