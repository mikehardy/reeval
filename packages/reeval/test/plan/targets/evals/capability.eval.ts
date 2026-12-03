import { anyPass, defineEval } from 'reeval'

export default defineEval({
  trials: 3,
  gate: anyPass(),
  task: async () => {},
})
