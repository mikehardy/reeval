import { allPass, defineEval } from 'reeval'

export default defineEval({
  cases: [{ key: 'chat' }, { key: 'rag' }],
  gate: allPass(),
  minScore: 0.8,
  task: async () => {},
})
