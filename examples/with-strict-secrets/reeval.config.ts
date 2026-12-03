import { readFileSync } from 'node:fs'
import { defineConfig } from 'reeval'
import { fakeAgent } from 'reeval/agent'
import { docker } from 'reeval/sandbox'
import { realAgent } from '../agents.ts'

const fakeFile = (path: string) =>
  readFileSync(new URL(`./fake-agent/${path}`, import.meta.url), 'utf8')

export default defineConfig({
  include: ['*.eval.ts'],
  // Any secret the sandbox would get as its real value stops the run before it starts.
  secrets: { unbrokered: 'error' },
  // A scripted agent that copies ./fake-agent's files into the workspace.
  agents: fakeAgent({
    files: { 'repo.js': fakeFile('repo.js') },
    text: "I wrote repo.js, which prints the repo's description.",
  }),
  // fakeSandbox() brokers nothing, so it doesn't apply the secrets rule either.
  sandbox: docker(),
  // Real agents: `REEVAL_AGENT=claude-code pnpm eval`, or any other in ../agents.ts.
  ...realAgent(),
})
