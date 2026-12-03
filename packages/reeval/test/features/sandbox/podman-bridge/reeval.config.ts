import { allPass, defineConfig } from 'reeval'
import { fakeAgent } from 'reeval/agent'

// Podman only: which network a rootless container is on is Podman's question.
export default defineConfig({
  gate: allPass(),
  agents: fakeAgent(),
})
