import { allPass, defineConfig } from 'reeval'
import { fakeAgent } from 'reeval/agent'

const SECRET = `ghp_${'a1B2'.repeat(9)}`

// REEVAL_FIXTURE_SANDBOX picks the tier: the fake sandbox (F) by default, or docker (D).
export default defineConfig({
  gate: allPass(),
  agents: fakeAgent({
    script: [
      [
        { write: { 'src/app.js': 'export const answer = 42\n' } },
        { reply: `done, token ${SECRET}` },
      ],
      [{ write: { 'NOTES.md': 'checked\n' } }],
    ],
  }),
})
