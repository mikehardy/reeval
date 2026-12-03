import { evaluate } from 'reeval/legacy'
import { base, skilled, terse } from '../../../plan/compare/evals/envs.ts'

evaluate(
  'one question',
  {
    compare: { baseline: base, variants: [skilled] },
    questions: [{ question: 'Which handles state more cleanly?', pairwise: true }],
  },
  async () => {},
)
evaluate(
  'two questions, one with its own model',
  {
    compare: { baseline: base, variants: [skilled, terse] },
    questions: [
      'How do the variants differ in how they handle state?',
      {
        question: 'Which follows the house style more closely?',
        pairwise: true,
        model: 'google/gemini-3.8-flash',
      },
    ],
  },
  async () => {},
)
evaluate(
  'pinned',
  {
    compare: { baseline: base, variants: [skilled] },
    questions: [{ question: 'Which is shorter?', pairwise: true }],
    pin: ['compare'],
  },
  async () => {},
)
