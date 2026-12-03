import { readFileSync } from 'node:fs'
import { defineConfig } from 'reeval'
import { claudeCode, fakeAgent } from 'reeval/agent'
import { vertex } from 'reeval/gateway'
import { fakeJudge } from 'reeval/judge'
import { docker, fakeSandbox } from 'reeval/sandbox'
import { realAgent } from '../agents.ts'

const fakeFile = (path: string) =>
  readFileSync(new URL(`./fake-agent/${path}`, import.meta.url), 'utf8')

const preset =
  process.env.REEVAL_AGENT === 'vertex'
    ? {
        agents: claudeCode({ model: 'claude-sonnet-5-5' }),
        sandbox: docker(),
        judge: { model: 'anthropic/claude-haiku-5-5' },
        gateway: [vertex()],
      }
    : realAgent()

export default defineConfig({
  include: ['*.eval.ts'],
  // A scripted agent that copies ./fake-agent's files into the workspace, so the graders run
  // without keys or Docker.
  agents: fakeAgent({
    files: {
      'src/math.js': fakeFile('src/math.js'),
      'test/math.test.js': fakeFile('test/math.test.js'),
    },
    text: 'I added multiply(a, b) to src/math.js and a test for it.',
  }),
  sandbox: fakeSandbox(),
  // A fixed score and no model call; REEVAL_AGENT sets a real judge model.
  judge: { model: fakeJudge({ score: 0.9 }) },
  // Real agents: `REEVAL_AGENT=vertex pnpm eval`, or any agent in ../agents.ts.
  ...preset,
})
