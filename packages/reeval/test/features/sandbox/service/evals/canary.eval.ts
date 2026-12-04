import { defineEval } from 'reeval'
import { observed } from 'reeval/graders'
import { isolated, open, payments, reached, task } from './env.ts'

// Must fail: under allow-all the sandbox reaches the host's listener directly.
export default defineEval({
  environment: open,
  services: [payments],
  graders: [
    reached,
    isolated,
    observed('charge', (amount) => amount === 4200),
    observed('undeclared', (name) => name === 'UsageError'),
  ],
  task,
})
