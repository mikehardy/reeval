import { allPass, defineEval, minLift } from 'reeval'
import { base, skilled } from '../envs.ts'

export default defineEval({
  compare: { baseline: base, variants: [skilled] },
  gate: [allPass(), minLift(0.2)],
  trials: 2,
  task: async () => {},
})
