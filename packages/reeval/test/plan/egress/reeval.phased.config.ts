import { defineConfig } from 'reeval'
import { fakeAgent } from 'reeval/agent'

export default defineConfig({
  agents: fakeAgent(),
  egress: {
    setup: 'allow-all',
    agent:
      process.env.REEVAL_TEST_EGRESS === 'agent-locked'
        ? 'deny-all'
        : { allow: ['config.example.com'] },
  },
})
