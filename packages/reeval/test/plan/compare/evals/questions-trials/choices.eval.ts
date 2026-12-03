import { allPass, defineEval } from 'reeval'

export default defineEval({
  trials: 2,
  gate: allPass(),
  minScore: 0.5,
  questions: [
    {
      question: 'Did the agent run the tests first?',
      choices: ['yes', 'no'],
      trajectory: 'tools',
    },
  ],
  task: async () => {},
})
