import { defineEval } from 'reeval'
import { observed } from 'reeval/graders'
import { closed, isolated, payments, phased, reached, task } from './env.ts'

// The sandbox reaches the service and nothing else, under deny-all and after a switch from
// allow-all, and task code reaches it at hostUrl.
export default defineEval({
  environment: [closed, phased],
  services: [payments],
  graders: [
    reached,
    isolated,
    observed('charge', (amount) => amount === 4200),
    observed('undeclared', (name) => name === 'UsageError'),
  ],
  task,
})
