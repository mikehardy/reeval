import { readFileSync } from 'node:fs'
import { defineConfig } from 'reeval'
import { fakeAgent } from 'reeval/agent'
import { docker } from 'reeval/sandbox'
import { realAgent } from '../agents.ts'

const fakeFile = (path: string) =>
  readFileSync(new URL(`./fake-agent/${path}`, import.meta.url), 'utf8')

export default defineConfig({
  include: ['*.eval.ts'],
  // A scripted agent that tries the npm registry first, as an agent looking for a package
  // might, then writes ./fake-agent's files into the workspace.
  agents: fakeAgent({
    script: [
      [
        { exec: 'curl -sS https://registry.npmjs.org/left-pad' },
        {
          write: {
            'src/math.js': fakeFile('src/math.js'),
            'test/math.test.js': fakeFile('test/math.test.js'),
          },
        },
        { reply: 'I added multiply(a, b) to src/math.js and a test for it.' },
      ],
    ],
  }),
  // fakeSandbox() can't enforce an egress policy, so the plan refuses deny-all on it.
  sandbox: docker(),
  // Real agents: `REEVAL_AGENT=claude-code pnpm eval`, or any other in ../agents.ts.
  ...realAgent(),
})
