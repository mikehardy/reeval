import { readFileSync } from 'node:fs'
import { allPass, defineConfig, defineSuite } from 'reeval'
import { fakeAgent } from 'reeval/agent'
import { fakeSandbox } from 'reeval/sandbox'
import { realAgent } from '../agents.ts'

const fakeFile = (path: string) =>
  readFileSync(new URL(`./fake-agent/${path}`, import.meta.url), 'utf8')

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
  // In CI the run is recorded and `pr` applies: one trial per cell, gated with allPass().
  record: 'ci',
  defaultSuite: { ci: 'pr' },
  suites: [defineSuite('pr', { maxTrials: 1, budget: { trials: 20 }, gate: allPass() })],
  ...realAgent(),
})
