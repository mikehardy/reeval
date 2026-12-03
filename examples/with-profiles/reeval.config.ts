import { readFileSync } from 'node:fs'
import { defineConfig, defineSuite } from 'reeval'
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
  trials: 2,
  // `pr` is picked whenever CI is set; `nightly` only with --suite nightly.
  defaultSuite: { ci: 'pr' },
  suites: [
    defineSuite('pr', { maxTrials: 1, budget: { trials: 10 } }),
    defineSuite('nightly', { trials: 4, record: 'always', budget: { duration: '2h' } }),
  ],
  ...realAgent(),
})
