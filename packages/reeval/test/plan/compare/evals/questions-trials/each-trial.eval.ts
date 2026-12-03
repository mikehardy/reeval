import { defineEval } from 'reeval'

// Freeform questions run on any eval, with or without a compare.
export default defineEval({
  questions: ['How did the agent find the failing test?'],
  task: async () => {},
})
