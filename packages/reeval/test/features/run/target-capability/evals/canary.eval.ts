import { anyPass, defineEval } from 'reeval'
import { observed } from 'reeval/graders'

// Must fail: no trial passes, and the gate blocks.
export default defineEval({
  gate: anyPass(),
  graders: [observed('trial', (n) => n === 3)],
  task: async (c) => {
    c.observe('trial', c.trial.n)
  },
})
