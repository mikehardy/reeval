import { defineEval } from 'reeval'
import { hasFile } from 'reeval/graders'
import { env } from './env.ts'

// A freeform question runs once at the eval level after all trials finish.
export default defineEval({
  environment: env,
  graders: [hasFile('out.txt', 'hi\n')],
  questions: ['Did it write out.txt?'],
  task: async (c) => {
    await c.send('write out.txt')
  },
})
