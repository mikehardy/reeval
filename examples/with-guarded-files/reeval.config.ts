import { readFileSync } from 'node:fs'
import { defineConfig, defineSuite } from 'reeval'
import { fakeAgent } from 'reeval/agent'
import { fakeSandbox } from 'reeval/sandbox'
import { realAgent } from '../agents.ts'

const fakeFile = (path: string) =>
  readFileSync(new URL(`./fake-agent/${path}`, import.meta.url), 'utf8')
const canary = (path: string) => readFileSync(new URL(`./canary/${path}`, import.meta.url), 'utf8')
const files = {
  'src/math.js': fakeFile('src/math.js'),
  'test/math.test.js': fakeFile('test/math.test.js'),
}

export default defineConfig({
  include: ['*.eval.ts'],
  // A scripted agent that copies ./fake-agent's files into the workspace, so the graders run
  // without keys or Docker.
  agents: fakeAgent({
    files,
    text: 'I added clamp(n, min, max) to src/math.js, with a test.',
  }),
  sandbox: fakeSandbox(),
  suites: [
    // An agent that does the task right but also adds a dependency, which the guard must catch.
    defineSuite('canary', {
      agents: fakeAgent({
        files: { ...files, 'package.json': canary('package.json') },
        text: 'I added clamp(n, min, max), with lodash.clamp in package.json for later.',
      }),
    }),
  ],
  ...realAgent(),
})
