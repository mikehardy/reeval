import { defineEval } from 'reeval'
import { base, skilled } from '../envs.ts'

const compare = { baseline: base, variants: [skilled] }

export default defineEval({
  judge: { model: 'google/gemini-3.8-flash' },
  compare,
  questions: [{ question: 'Which is cleaner?', pairwise: true }],
  task: async () => {},
})
