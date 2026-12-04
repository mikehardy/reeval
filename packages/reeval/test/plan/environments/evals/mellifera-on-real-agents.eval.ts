import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineEnvironment, defineEval } from 'reeval'
import { cursor, pi } from 'reeval/agent'
import { createMellifera } from 'reeval/internal/mellifera'

const here = dirname(fileURLToPath(import.meta.url))
const mellifera = createMellifera({
  knownHosts: { kind: 'file', path: join(here, 'known_hosts') },
  requesterKey: { kind: 'file', path: join(here, 'requester_key') },
})

const linux = defineEnvironment('linux', {
  sandbox: mellifera({ kind: 'linux-self-hosted' }),
  egress: 'allow-all',
})

export default defineEval({
  environment: linux,
  agents: [cursor({ model: 'composer-2.5' }), pi({ model: 'google/gemini-3.8-flash' })],
  task: async () => {},
})
