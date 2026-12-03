import { defineEval } from 'reeval'
import { hasFile } from 'reeval/graders'
import { marked, plain } from './env.ts'

// A study: gate: false only reports, so its misses in both environments fail the eval, never the run.
export default defineEval({
  compare: { baseline: plain, variants: [marked] },
  gate: false,
  graders: [hasFile('marker.txt', /nope/)],
  task: async (c) => {
    // A session keeps the workspace hasFile reads; the exec starts one.
    await c.exec('true')
  },
})
