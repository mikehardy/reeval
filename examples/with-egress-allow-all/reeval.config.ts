import { readFileSync } from 'node:fs'
import { defineConfig } from 'reeval'
import { fakeAgent } from 'reeval/agent'
import { docker } from 'reeval/sandbox'
import { realAgent } from '../agents.ts'

const fakeFile = (path: string) =>
  readFileSync(new URL(`./fake-agent/${path}`, import.meta.url), 'utf8')

export default defineConfig({
  include: ['*.eval.ts'],
  // A scripted agent that copies ./fake-agent's files into the workspace.
  agents: fakeAgent({
    files: { 'banner.sh': fakeFile('banner.sh') },
    text: "I wrote banner.sh, which prints github.com's SSH banner.",
  }),
  // fakeSandbox() runs on the host's network, where raw TCP always works.
  sandbox: docker(),
  // Real agents: `REEVAL_AGENT=claude-code pnpm eval`, or any other in ../agents.ts.
  ...realAgent(),
})
