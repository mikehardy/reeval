import { readFileSync } from 'node:fs'
import { defineConfig } from 'reeval'
import { fakeAgent } from 'reeval/agent'
import { realAgent } from '../agents.ts'

const fakeFile = (path: string) =>
  readFileSync(new URL(`./fake-agent/${path}`, import.meta.url), 'utf8')

export default defineConfig({
  include: ['*.eval.ts'],
  // A scripted agent that copies ./fake-agent's files into the workspace. The environment's
  // Python sandbox still applies, so even the fake agent runs in Docker.
  agents: fakeAgent({
    files: {
      'fizzbuzz.py': fakeFile('fizzbuzz.py'),
      'test_fizzbuzz.py': fakeFile('test_fizzbuzz.py'),
    },
    text: 'I wrote fizzbuzz.py and its unittest tests in test_fizzbuzz.py.',
  }),
  // Real agents: `REEVAL_AGENT=claude-code pnpm eval`, or any other in ../agents.ts.
  ...realAgent(),
})
