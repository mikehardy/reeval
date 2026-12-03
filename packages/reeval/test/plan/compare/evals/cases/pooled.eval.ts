import { allPass, defineEval, minLift } from 'reeval'
import { base, skilled } from '../envs.ts'

export default defineEval({
  cases: [{ key: 'ada' }, { key: 'grace' }, { key: 'linus' }],
  compare: { baseline: base, variants: [skilled] },
  gate: [allPass(), minLift(0.2)],
  task: async () => {},
})
