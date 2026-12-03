import { readFileSync } from 'node:fs'
import { defineConfig } from 'reeval'
import { fakeAgent } from 'reeval/agent'
import { fakeSandbox } from 'reeval/sandbox'
import { realAgent } from '../agents.ts'

const fakeFile = (path: string) =>
  readFileSync(new URL(`./fake-agent/${path}`, import.meta.url), 'utf8')

export default defineConfig({
  include: ['*.eval.ts'],
  // A scripted agent with one list of steps per c.send(). `exec` runs a real command in the
  // sandbox, reported as a shell call; `write` edits files; `reply` is the turn's final message.
  agents: fakeAgent({
    script: [
      [
        { exec: 'ls src test' },
        {
          write: {
            'src/math.js': fakeFile('src/math.js'),
            'test/math.test.js': fakeFile('test/math.test.js'),
          },
        },
        { reply: 'I added multiply(a, b) to src/math.js and a test for it.' },
      ],
      [{ exec: 'node --test' }, { reply: 'All 2 tests pass.' }],
    ],
  }),
  sandbox: fakeSandbox(),
  // Real agents: `REEVAL_AGENT=claude-code pnpm eval`, or any other in ../agents.ts.
  ...realAgent(),
})
