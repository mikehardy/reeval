import { defineConfig, defineEnvironment } from 'reeval'
import { fakeAgent } from 'reeval/agent'
import { fakeSandbox } from 'reeval/sandbox'

// REEVAL_EGRESS_FAKE=1 swaps in the fake sandbox, which can't enforce a policy: the plan exits 2.
const fake = defineEnvironment('fake', { sandbox: fakeSandbox() })
const mode = process.env.REEVAL_TEST_EGRESS

export default defineConfig({
  agents: fakeAgent(),
  ...(process.env.REEVAL_EGRESS_FAKE === '1' ? { environment: fake } : {}),
  egress:
    mode === 'locked'
      ? 'deny-all'
      : mode === 'setup-open'
        ? { setup: 'allow-all', agent: { allow: ['config.example.com'] } }
        : { allow: ['config.example.com'] },
})
