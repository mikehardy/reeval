import { readFileSync } from 'node:fs'
import { defineConfig } from 'reeval'
import { claudeCode, codex, cursor, fakeAgent } from 'reeval/agent'
import { docker, fakeSandbox } from 'reeval/sandbox'
import { realAgent } from '../agents.ts'

const fakeFile = (path: string) =>
  readFileSync(new URL(`./fake-agent/${path}`, import.meta.url), 'utf8')
const files = {
  'src/math.js': fakeFile('src/math.js'),
  'test/math.test.js': fakeFile('test/math.test.js'),
}

const preset =
  process.env.REEVAL_AGENT === 'agents'
    ? {
        agents: [
          claudeCode({ model: 'claude-sonnet-5' }),
          codex({ model: 'gpt-5.6-luna' }),
          cursor({ model: 'composer-2.5' }),
        ],
        sandbox: docker(),
      }
    : realAgent()

export default defineConfig({
  include: ['*.eval.ts'],
  // Two scripted agents that copy ./fake-agent's files into the workspace, each its own cell, so
  // the checks run without keys or Docker. The second runs the tests first, as a careful agent
  // would.
  agents: [
    fakeAgent({ id: 'fake-quick', files }),
    fakeAgent({ id: 'fake-careful', script: [[{ exec: 'node --test' }]], files }),
  ],
  sandbox: fakeSandbox(),
  ...preset,
})
