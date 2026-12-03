import { readFileSync } from 'node:fs'
import { defineConfig } from 'reeval'
import { fakeAgent } from 'reeval/agent'
import { fakeSandbox } from 'reeval/sandbox'
import { realAgent } from '../agents.ts'

const fakeFile = (path: string) =>
  readFileSync(new URL(`./fake-agent/${path}`, import.meta.url), 'utf8')

// The fake's rules land in AGENTS.md. It writes the changelog as those rules say: the typed
// entry when they spell out the format, a plain line when they only ask for one.
const changelog = `if grep -q 'feat' AGENTS.md; then
  printf '## Unreleased\\n\\n- feat: add multiply(a, b) to src/math.js\\n' > CHANGELOG.md
else
  printf '# Changelog\\n\\nAdded multiply(a, b).\\n' > CHANGELOG.md
fi`

export default defineConfig({
  include: ['*.eval.ts'],
  // A scripted agent that copies ./fake-agent's files into the workspace and follows its rules
  // file, so the environments differ without keys or Docker.
  agents: fakeAgent({
    script: [[{ exec: changelog }]],
    files: { 'src/math.js': fakeFile('src/math.js') },
    text: 'I added multiply(a, b) to src/math.js and recorded it in CHANGELOG.md.',
  }),
  sandbox: fakeSandbox(),
  // Real agents: `REEVAL_AGENT=claude-code pnpm eval`, or any other in ../agents.ts.
  ...realAgent(),
})
