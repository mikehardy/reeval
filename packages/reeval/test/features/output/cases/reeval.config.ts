import { allPass, defineConfig } from 'reeval'
import { fakeAgent } from 'reeval/agent'
import { fakeSandbox } from 'reeval/sandbox'

export default defineConfig({
  gate: allPass(),
  agents: fakeAgent({}),
  sandbox: fakeSandbox(),
})
