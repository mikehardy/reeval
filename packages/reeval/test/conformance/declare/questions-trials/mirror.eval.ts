import { allPass } from 'reeval'
import { evaluate } from 'reeval/legacy'
import { base, skilled } from '../../../plan/compare/evals/envs.ts'

// Freeform questions run on any eval, with or without a compare.
evaluate(
  'asked of each trial',
  { questions: ['How did the agent find the failing test?'] },
  async () => {},
)
evaluate(
  'with choices',
  {
    trials: 2,
    gate: allPass(),
    minScore: 0.5,
    questions: ['Did the agent run the tests first?'],
  },
  async () => {},
)
evaluate(
  'beside a compare',
  {
    compare: { baseline: base, variants: [skilled] },
    questions: [
      'What did the agent read first?',
      { question: 'Which is cleaner?', pairwise: true },
    ],
  },
  async () => {},
)
evaluate(
  'across harnesses without a compare',
  {
    questions: ['How did the agents differ in how they explained their changes?'],
  },
  async () => {},
)
