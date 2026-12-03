import { defineEval } from 'reeval'
import { pageStatus } from 'reeval/graders'
import { baseline, variant } from './env.ts'

// The pairwise question's trace is saved with masked prompts and blinded order-swapped passes.
export default defineEval({
  compare: { baseline: baseline, variants: [variant] },
  graders: [pageStatus('landing', 200)],
  questions: [{ question: 'Which page looks better?', pairwise: true }],
  task: async (c) => {
    await c.send(`write the page for ${process.env.REEVAL_FIXTURE_TOKEN}`)
    const server = await c.serve('node server.mjs')
    await c.capture(server, { name: 'aside' })
    await c.capture(server, { name: 'landing' })
  },
})
