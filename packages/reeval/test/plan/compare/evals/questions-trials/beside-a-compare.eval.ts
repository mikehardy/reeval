import { defineEval } from 'reeval'
import { base, skilled } from '../envs.ts'

export default defineEval({
  compare: { baseline: base, variants: [skilled] },
  questions: ['What did the agent read first?', { question: 'Which is cleaner?', pairwise: true }],
  task: async () => {},
})
