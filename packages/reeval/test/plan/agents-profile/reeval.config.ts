import { defineConfig, defineSuite } from 'reeval'
import { fakeAgent } from 'reeval/agent'
import { fakeSandbox } from 'reeval/sandbox'

export default defineConfig({
  agents: fakeAgent({ id: 'file' }),
  sandbox: fakeSandbox(),
  suites: [defineSuite('ci', { agents: fakeAgent({ id: 'profile' }) })],
})
