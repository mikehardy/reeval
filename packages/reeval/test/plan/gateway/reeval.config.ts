import { defineConfig, defineSuite } from 'reeval'
import { fakeAgent } from 'reeval/agent'
import { direct } from 'reeval/gateway'
import { fakeSandbox } from 'reeval/sandbox'

export default defineConfig({
  agents: fakeAgent({ id: 'a' }),
  sandbox: fakeSandbox(),
  gateway: [direct()],
  suites: [defineSuite('pinned', { agents: fakeAgent({ id: 'p', gateway: 'direct' }) })],
})
