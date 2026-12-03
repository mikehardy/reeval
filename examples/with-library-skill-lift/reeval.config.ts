import { readFileSync } from 'node:fs'
import { defineConfig } from 'reeval'
import { fakeAgent } from 'reeval/agent'
import { fakeSandbox } from 'reeval/sandbox'
import { realAgent } from '../agents.ts'

const fakeFile = (path: string) =>
  readFileSync(new URL(`./fake-agent/${path}`, import.meta.url), 'utf8')

export default defineConfig({
  include: ['*.eval.ts'],
  // A scripted agent that copies ./fake-agent's page into the workspace with plain/'s guessed
  // colors, or skill/'s brand ones when it has the skill, so the compare shows a lift without
  // keys or Docker.
  agents: fakeAgent({
    files: { 'index.html': fakeFile('index.html'), 'styles.css': fakeFile('plain/styles.css') },
    text: 'styles.css gives the page warm colors and serif body text.',
    withSkill: {
      files: {
        'index.html': fakeFile('index.html'),
        'styles.css': fakeFile('skill/styles.css'),
      },
      text: "styles.css uses Anthropic's brand colors, Poppins headings and Lora body text.",
    },
  }),
  sandbox: fakeSandbox(),
  // Real agents: `REEVAL_AGENT=claude-code pnpm eval`, or any other in ../agents.ts.
  ...realAgent(),
})
