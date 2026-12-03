import { defineEval } from 'reeval'
import { base, skilled, terse } from '../envs.ts'

export default defineEval({
  compare: { baseline: base, variants: [skilled, terse] },
  questions: [
    'How do the variants differ in how they handle state?',
    {
      question: 'Which follows the house style more closely?',
      pairwise: true,
      model: 'google/gemini-3.8-flash',
    },
  ],
  task: async () => {},
})
