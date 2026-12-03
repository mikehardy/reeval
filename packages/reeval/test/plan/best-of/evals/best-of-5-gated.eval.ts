import { allPass, defineEval } from 'reeval'

export default defineEval({ trials: { bestOf: 5 }, gate: allPass(), task: async () => {} })
