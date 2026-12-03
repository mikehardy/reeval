import { allPass, defineConfig, defineSuite } from 'reeval'
import { fakeAgent } from 'reeval/agent'

export default defineConfig({
  agents: [fakeAgent({ id: 'a' }), fakeAgent({ id: 'b' })],
  suites: [defineSuite('blocking', { gate: allPass() })],
})
