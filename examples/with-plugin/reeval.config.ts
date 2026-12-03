import { readFileSync } from 'node:fs'
import { defineConfig } from 'reeval'
import { fakeAgent } from 'reeval/agent'
import { fakeSandbox } from 'reeval/sandbox'
import { realAgent } from '../agents.ts'

const fakeFile = (path: string) =>
  readFileSync(new URL(`./fake-agent/${path}`, import.meta.url), 'utf8')

export default defineConfig({
  include: ['*.eval.ts'],
  // A scripted agent that calls the plugin's MCP server, as an agent following the release skill
  // would, then copies ./fake-agent's files into the workspace, so the graders run without keys or
  // Docker.
  agents: fakeAgent({
    script: [[{ mcp: 'release:releases/next_version' }]],
    files: {
      'package.json': fakeFile('package.json'),
      'CHANGELOG.md': fakeFile('CHANGELOG.md'),
    },
    text: 'Released 1.3.0: package.json and CHANGELOG.md are updated.',
  }),
  sandbox: fakeSandbox(),
  // Real agents: `REEVAL_AGENT=claude-code pnpm eval`, or any other in ../agents.ts.
  ...realAgent(),
})
