import { readFileSync } from 'node:fs'
import { defineConfig } from 'reeval'
import { fakeAgent } from 'reeval/agent'
import { docker } from 'reeval/sandbox'
import { realAgent } from '../agents.ts'

const fakeFile = (path: string) =>
  readFileSync(new URL(`./fake-agent/${path}`, import.meta.url), 'utf8')

export default defineConfig({
  include: ['*.eval.ts'],
  // A scripted agent that reads the skill's SKILL.md, but not its reference, then copies
  // ./fake-agent's files into the workspace, so the skill's reads show without keys.
  agents: fakeAgent({
    script: [[{ exec: 'cat ~/.agents/skills/jsdoc/SKILL.md' }]],
    files: { 'src/math.js': fakeFile('src/math.js') },
    text: 'I added multiply(a, b) to src/math.js, with a JSDoc block.',
  }),
  // Docker, not the fake sandbox: only there does reeval list the files the skill placed.
  sandbox: docker(),
  // Real agents: `REEVAL_AGENT=claude-code pnpm eval`, or any other in ../agents.ts.
  ...realAgent(),
})
