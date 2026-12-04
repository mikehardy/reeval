import { readFileSync } from 'node:fs'
import { defineConfig } from 'reeval'
import { fakeAgent } from 'reeval/agent'
import { docker } from 'reeval/sandbox'
import { realAgent } from '../agents.ts'

export default defineConfig({
  include: ['*.eval.ts'],
  // A scripted agent that checks the API is up, as an agent would, then writes
  // ./fake-agent's checkout.js into the workspace.
  agents: fakeAgent({
    script: [
      [
        { exec: 'curl -sS "$PAYMENTS_URL/health"' },
        {
          write: {
            'src/checkout.js': readFileSync(
              new URL('./fake-agent/src/checkout.js', import.meta.url),
              'utf8',
            ),
          },
        },
        { reply: 'checkout() now creates a charge with the payments API.' },
      ],
    ],
  }),
  // Services run beside a Docker sandbox, on its own engine.
  sandbox: docker(),
  // Real agents: `REEVAL_AGENT=claude-code pnpm eval`, or any other in ../agents.ts.
  ...realAgent(),
})
