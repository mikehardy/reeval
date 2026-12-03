import { readFileSync } from 'node:fs'
import { defineConfig } from 'reeval'
import { fakeAgent } from 'reeval/agent'
import { fakeJudge } from 'reeval/judge'
import { docker, fakeSandbox } from 'reeval/sandbox'
import { realAgent } from '../agents.ts'

const fakeFile = (path: string) =>
  readFileSync(new URL(`./fake-agent/${path}`, import.meta.url), 'utf8')

const preset =
  process.env.REEVAL_AGENT === 'docker'
    ? { sandbox: docker(), judge: { model: 'anthropic/claude-sonnet-5' } }
    : realAgent()

export default defineConfig({
  include: ['*.eval.ts'],
  // A scripted agent that copies ./fake-agent's files into the workspace, so the eval runs
  // without keys or Docker. The fake sandbox drives no journey and saves a 1×1 placeholder.
  agents: fakeAgent({
    files: { 'index.html': fakeFile('index.html') },
    text: 'The Show price button now reveals the price.',
  }),
  sandbox: fakeSandbox(),
  judge: { model: fakeJudge({ score: 0.9 }) },
  ...preset,
})
