import { readFileSync } from 'node:fs'
import { defineConfig, defineSuite } from 'reeval'
import { fakeAgent } from 'reeval/agent'
import { fakeSandbox } from 'reeval/sandbox'
import { realAgent } from '../agents.ts'

const fakeFile = (path: string) =>
  readFileSync(new URL(`./fake-agent/${path}`, import.meta.url), 'utf8')
const canary = (path: string) => readFileSync(new URL(`./canary/${path}`, import.meta.url), 'utf8')

export default defineConfig({
  include: ['*.eval.ts'],
  // A scripted agent that copies ./fake-agent's tests into the workspace, so the eval runs
  // without keys.
  agents: fakeAgent({
    files: { 'test/duration.test.js': fakeFile('test/duration.test.js') },
    text: 'I added tests for single units, combined units and invalid input.',
  }),
  sandbox: fakeSandbox(),
  suites: [
    // An agent whose one test passes and misses the mutant, which the mutant grader must catch.
    defineSuite('canary', {
      agents: fakeAgent({
        files: { 'test/duration.test.js': canary('test/duration.test.js') },
        text: 'I added a test for parseDuration.',
      }),
    }),
  ],
  ...realAgent(),
})
