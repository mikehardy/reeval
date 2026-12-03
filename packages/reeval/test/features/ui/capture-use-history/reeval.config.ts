import { allPass, defineConfig } from 'reeval'
import { fakeAgent } from 'reeval/agent'

export default defineConfig({
  gate: allPass(),
  agents: fakeAgent({}),
  capture: { model: 'anthropic/scripted-vision' },
})
