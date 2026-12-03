import { readFileSync } from 'node:fs'
import { defineConfig } from 'reeval'
import { fakeAgent } from 'reeval/agent'
import { fakeSandbox } from 'reeval/sandbox'
import { realAgent } from '../agents.ts'

const fakeFile = (path: string) =>
  readFileSync(new URL(`./fake-agent/${path}`, import.meta.url), 'utf8')

export default defineConfig({
  include: ['*.eval.ts'],
  // A scripted agent that writes ./fake-agent's files, then runs the tests as a shell tool call,
  // so the trajectory has an edit and a command to grade without keys or Docker.
  agents: fakeAgent({
    script: [
      [
        {
          write: {
            'src/math.js': fakeFile('src/math.js'),
            'test/math.test.js': fakeFile('test/math.test.js'),
          },
        },
        { exec: 'node --test' },
        { reply: 'I added multiply(a, b) to src/math.js with a test, and the tests pass.' },
      ],
    ],
  }),
  sandbox: fakeSandbox(),
  // Real agents: `REEVAL_AGENT=claude-code pnpm eval`, or any other in ../agents.ts.
  ...realAgent(),
})
