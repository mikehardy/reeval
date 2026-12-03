import { defineEval } from 'reeval'
import { base, skilled } from '../envs.ts'

const compare = { baseline: base, variants: [skilled] }

export default defineEval({
  judge: { model: 'openai/gpt-5.5' },
  compare,
  questions: [{ question: 'Which is shorter?', pairwise: true }],
  task: async () => {},
})
