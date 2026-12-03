import { defineEval } from 'reeval'

// A skipped eval asks nothing, so the pairwise question needs nothing to vary.
export default defineEval({
  questions: [{ question: 'Which is shorter?', pairwise: true }],
  skip: true,
  task: async () => {},
})
