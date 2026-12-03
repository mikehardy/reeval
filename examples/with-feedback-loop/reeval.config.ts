import { readFileSync } from 'node:fs'
import { defineConfig } from 'reeval'
import { fakeAgent } from 'reeval/agent'
import { fakeJudge } from 'reeval/judge'
import { fakeSandbox } from 'reeval/sandbox'
import { realAgent } from '../agents.ts'

const fakeFile = (path: string) =>
  readFileSync(new URL(`./fake-agent/${path}`, import.meta.url), 'utf8')
const turn = (n: number) => ({
  'src/notes.js': fakeFile(`turn-${n}/src/notes.js`),
  'test/notes.test.js': fakeFile(`turn-${n}/test/notes.test.js`),
})

export default defineConfig({
  include: ['*.eval.ts'],
  // A scripted agent that copies ./fake-agent/turn-1 into the workspace on the first turn and
  // ./fake-agent/turn-2 on the second, and a judge with a fixed score, so the graders run without
  // keys or Docker.
  agents: fakeAgent({
    script: [
      [{ write: turn(1) }, { reply: 'listNotes({ page }) returns ten notes a page, with a test.' }],
      [{ write: turn(2) }, { reply: 'listNotes({ cursor }) pages by cursor now; tests updated.' }],
    ],
  }),
  sandbox: fakeSandbox(),
  judge: { model: fakeJudge({ score: 0.9 }) },
  // Real agents: `REEVAL_AGENT=claude-code pnpm eval`, or any other in ../agents.ts.
  ...realAgent(),
})
