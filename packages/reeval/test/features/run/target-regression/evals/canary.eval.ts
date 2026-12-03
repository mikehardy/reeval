import { allPass, defineEval } from 'reeval'
import { plain } from './env.ts'
import { half, whole } from './graders.ts'

// Must fail: the same 0.75 is below minScore 0.8.
export default defineEval({
  environment: plain,
  gate: allPass(),
  minScore: 0.8,
  graders: [half, whole],
  task: async (c) => void (await c.send('build it')),
})
