import { readFileSync } from 'node:fs'
import { defineConfig } from 'reeval'
import { fakeAgent } from 'reeval/agent'
import { fakeExplain } from 'reeval/judge'
import { docker, fakeSandbox } from 'reeval/sandbox'
import { realAgent } from '../agents.ts'

const fakeFile = (path: string) =>
  readFileSync(new URL(`./fake-agent/${path}`, import.meta.url), 'utf8')

const preset = process.env.REEVAL_AGENT === 'docker' ? { sandbox: docker() } : realAgent()

export default defineConfig({
  include: ['*.eval.ts'],
  // A scripted agent that copies ./fake-agent's files into the workspace: both environments add the
  // button, and only the one with the skill styles it. The fake sandbox saves a 1×1 placeholder
  // for each screenshot.
  agents: fakeAgent({
    files: { 'index.html': fakeFile('without-skill/index.html') },
    text: 'I added a Sign up button under the intro paragraph.',
    withSkill: {
      files: { 'index.html': fakeFile('with-skill/index.html') },
      text: 'I added a Sign up button in the brand blue under the intro paragraph.',
    },
  }),
  sandbox: fakeSandbox(),
  // The model that answers the questions. This fake votes for the side whose diff has the
  // brand blue, without looking at the screenshots; set one that takes images, such as
  // 'anthropic/claude-sonnet-5', for real votes.
  explain: {
    model: fakeExplain({ vote: (pair) => (pair.a.diff?.includes('#2563eb') ? 'A' : 'B') }),
  },
  ...preset,
})
