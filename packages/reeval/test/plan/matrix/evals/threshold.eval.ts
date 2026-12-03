import { allPass, defineEval } from 'reeval'

export default defineEval({ trials: 5, gate: allPass(), minScore: 0.8, task: async () => {} })
