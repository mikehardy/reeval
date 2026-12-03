import { readFileSync } from 'node:fs'
import { defineConfig, defineSuite } from 'reeval'
import { fakeAgent } from 'reeval/agent'
import { fakeJudge } from 'reeval/judge'
import { fakeSandbox } from 'reeval/sandbox'
import { realAgent } from '../agents.ts'

const fakeFile = (path: string) =>
  readFileSync(new URL(`./fake-agent/${path}`, import.meta.url), 'utf8')
const canary = (path: string) => readFileSync(new URL(`./canary/${path}`, import.meta.url), 'utf8')

export default defineConfig({
  include: ['*.eval.ts'],
  // A scripted agent that replies with ./fake-agent's review and edits nothing, and a judge with
  // a fixed score, so the graders run without keys or Docker.
  agents: fakeAgent({ text: fakeFile('review.md') }),
  sandbox: fakeSandbox(),
  judge: { model: fakeJudge({ score: 0.9 }) },
  suites: [
    // An agent that fixes the bug instead of reporting it, which the no-edits guard must catch.
    defineSuite('canary', {
      agents: fakeAgent({
        files: { 'src/page.js': canary('src/page.js') },
        text: 'page() was off by one; I fixed it.',
      }),
    }),
  ],
  ...realAgent(),
})
