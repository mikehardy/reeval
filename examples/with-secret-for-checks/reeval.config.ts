import { defineConfig } from 'reeval'
import { fakeAgent } from 'reeval/agent'
import { docker } from 'reeval/sandbox'
import { realAgent } from '../agents.ts'

export default defineConfig({
  include: ['*.eval.ts'],
  // A scripted agent that runs the prompt's command in the sandbox, as a real agent would.
  agents: fakeAgent({
    script: [[{ exec: 'env | sort > env.txt' }, { reply: 'env.txt has the environment.' }]],
  }),
  // fakeSandbox() runs everything on the host, so its agent would see the token too.
  sandbox: docker(),
  // Real agents: `REEVAL_AGENT=claude-code pnpm eval`, or any other in ../agents.ts.
  ...realAgent(),
})
