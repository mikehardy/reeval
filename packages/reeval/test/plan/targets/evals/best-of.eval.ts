import { allPass, defineEval } from 'reeval'

// Each hit is a trial that meets minScore; a majority of hits passes.
export default defineEval({
  trials: { bestOf: 3 },
  gate: allPass(),
  minScore: 0.8,
  task: async () => {},
})
