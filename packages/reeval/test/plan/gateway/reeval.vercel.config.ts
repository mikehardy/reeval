import { defineConfig } from 'reeval'
import { claudeCode, codex, cursor, goose, grokBuild, pi } from 'reeval/agent'
import { direct, vercel } from 'reeval/gateway'

const codexPin = process.env.REEVAL_TEST_VERCEL_PIN === '1'

export default defineConfig({
  agents: codexPin
    ? codex({ model: 'gpt-5.4-mini', gateway: 'vercel' })
    : [
        claudeCode({ model: 'claude-sonnet-5-5' }),
        codex({ model: 'gpt-5.4-mini' }),
        cursor({ model: 'composer-2.5' }),
        goose({ model: 'google/gemini-3.8-flash' }),
        pi({ model: 'google/gemini-3.8-flash' }),
        pi({ model: 'anthropic/claude-haiku-4.5' }),
        grokBuild({ model: 'grok-4.6' }),
      ],
  gateway: codexPin ? [direct(), vercel()] : [vercel()],
})
