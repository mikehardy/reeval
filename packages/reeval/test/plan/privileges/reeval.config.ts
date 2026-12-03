import { defineConfig, defineEnvironment } from 'reeval'
import { fakeAgent } from 'reeval/agent'
import { docker } from 'reeval/sandbox'

export const net = defineEnvironment('net', {
  sandbox: docker({ capabilities: ['NET_RAW'] }),
})

export const rooted = defineEnvironment('rooted', {
  sandbox: docker({ root: true }),
})

// The config environment adds a capability; REEVAL_ROOTED=1 swaps to the rooted environment.
export default defineConfig({
  agents: fakeAgent(),
  environment: process.env.REEVAL_ROOTED === '1' ? rooted : net,
})
