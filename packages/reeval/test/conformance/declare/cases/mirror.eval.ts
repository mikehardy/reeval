import { allPass, minLift } from 'reeval'
import { evaluate } from 'reeval/legacy'
import { base, skilled } from '../../../plan/compare/evals/envs.ts'

evaluate(
  'pooled',
  {
    cases: [{ key: 'ada' }, { key: 'grace' }, { key: 'linus' }],
    compare: { baseline: base, variants: [skilled] },
    gate: [allPass(), minLift(0.2)],
  },
  async () => {},
)
evaluate(
  'keyed',
  {
    cases: [
      { key: 'ada', who: 'Ada Lovelace' },
      { key: 'grace', who: 'Grace Hopper' },
    ],
    compare: { baseline: base, variants: [skilled] },
  },
  async () => {},
)
evaluate('one case is not pooled', { cases: [{ key: 'only' }] }, async () => {})
