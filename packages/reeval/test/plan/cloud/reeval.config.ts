import { defineConfig, defineSuite } from 'reeval'
import { fakeAgent } from 'reeval/agent'
import { fakeSandbox } from 'reeval/sandbox'

export default defineConfig({
  agents: fakeAgent(),
  sandbox: fakeSandbox(),
  cloud: true,
  suites: [defineSuite('there', { trials: 2 })],
})
