import { allPass, defineConfig } from 'reeval'
import { fakeAgent } from 'reeval/agent'

export default defineConfig({
  gate: allPass(),
  agents: fakeAgent({}),
  // No capture.model, and explain.model is an evaluation model that can't drive a journey: the
  // config's judge is the journey's model.
  explain: { model: 'typesafe-ai/jev-1.14.0' },
  judge: { model: 'google/gemini-3.8-flash' },
})
