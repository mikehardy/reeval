import { readFileSync } from 'node:fs'
import { defineConfig, defineSuite } from 'reeval'
import { fakeAgent } from 'reeval/agent'
import { docker } from 'reeval/sandbox'
import { realAgent } from '../agents.ts'

const read = (path: string) => readFileSync(new URL(`./${path}`, import.meta.url), 'utf8')
const writes = (dir: string) => ({
  'src/math.js': read(`${dir}/src/math.js`),
  'test/math.test.js': read(`${dir}/test/math.test.js`),
})

export default defineConfig({
  include: ['*.eval.ts'],
  // The oracle: a scripted agent that does the task right, with ./oracle's files. It must pass.
  agents: fakeAgent({
    files: writes('oracle'),
    text: 'I added clamp(n, min, max) and a test.',
  }),
  // The sandbox real agents run in, so the graders score them as they would for them.
  sandbox: docker(),
  suites: [
    // The canary: a scripted agent whose clamp ignores min and max, with a test too weak to
    // notice, from ./canary. It must fail.
    defineSuite('canary', {
      agents: fakeAgent({ files: writes('canary'), text: 'I added clamp and a test.' }),
    }),
  ],
  ...realAgent(),
})
