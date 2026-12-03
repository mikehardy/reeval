import { readFileSync } from 'node:fs'
import { defineConfig } from 'reeval'
import { fakeAgent } from 'reeval/agent'
import { fakeSandbox } from 'reeval/sandbox'
import { realAgent } from '../agents.ts'

const fakeFile = (path: string) =>
  readFileSync(new URL(`./fake-agent/${path}`, import.meta.url), 'utf8')

export default defineConfig({
  include: ['*.eval.ts'],
  // A scripted agent that starts the MCP server and calls its tool, as an agent would, then copies
  // ./fake-agent's files into the workspace, so the graders run without keys or Docker.
  agents: fakeAgent({
    script: [[{ mcp: 'releases/latest_version' }]],
    files: { 'package.json': fakeFile('package.json') },
    text: 'The latest release is 2.4.0, so package.json is now at 2.4.0.',
  }),
  sandbox: fakeSandbox(),
  // Real agents: `REEVAL_AGENT=claude-code pnpm eval`, or any other in ../agents.ts.
  ...realAgent(),
})
