import { defineEval } from 'reeval'
import { base, skilled } from '../envs.ts'

const compare = { baseline: base, variants: [skilled] }

export default defineEval({
  compare,
  questions: [{ question: 'Which is clearer?', pairwise: true }],
  task: async () => {},
})
