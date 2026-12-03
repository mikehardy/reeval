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
  // A scripted agent that runs the tests, then copies ./fake-agent's files into the workspace,
  // so the graders run without keys or Docker.
  agents: fakeAgent({
    script: [[{ exec: 'node --test' }]],
    files: {
      'src/math.js': fakeFile('src/math.js'),
      'README.md': fakeFile('README.md'),
    },
    text: 'I added multiply(a, b) to src/math.js and listed it in README.md.',
  }),
  sandbox: fakeSandbox(),
  // A fixed score and no model call; each profile sets its own judge model, which wins.
  judge: { model: fakeJudge({ score: 0.9 }) },
  // Real agents: `REEVAL_AGENT=claude-code pnpm eval`, or any other in ../agents.ts.
  ...realAgent(),
})
