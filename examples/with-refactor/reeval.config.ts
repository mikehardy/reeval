import { readFileSync } from 'node:fs'
import { defineConfig } from 'reeval'
import { fakeAgent } from 'reeval/agent'
import { fakeJudge } from 'reeval/judge'
import { fakeSandbox } from 'reeval/sandbox'
import { realAgent } from '../agents.ts'

const fakeFile = (path: string) =>
  readFileSync(new URL(`./fake-agent/${path}`, import.meta.url), 'utf8')

export default defineConfig({
  include: ['*.eval.ts'],
  // A scripted agent that copies ./fake-agent's files into the workspace, and a judge with a
  // fixed score, so the graders run without keys or Docker.
  agents: fakeAgent({
    files: {
      'src/parse.js': fakeFile('src/parse.js'),
      'src/users.js': fakeFile('src/users.js'),
      'src/orders.js': fakeFile('src/orders.js'),
    },
    text: 'I moved the parsing into parseRecord() in src/parse.js; users.js and orders.js use it.',
  }),
  sandbox: fakeSandbox(),
  judge: { model: fakeJudge({ score: 0.9 }) },
  // Real agents: `REEVAL_AGENT=claude-code pnpm eval`, or any other in ../agents.ts.
  ...realAgent(),
})
