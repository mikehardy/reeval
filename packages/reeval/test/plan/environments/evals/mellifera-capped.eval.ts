import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineEnvironment, defineEval } from 'reeval'
import { createMellifera } from 'reeval/internal/mellifera'

const here = dirname(fileURLToPath(import.meta.url))
const mellifera = createMellifera({
  knownHosts: { kind: 'file', path: join(here, 'known_hosts') },
  requesterKey: { kind: 'file', path: join(here, 'requester_key') },
})

const capped = defineEnvironment('capped', {
  sandbox: mellifera({ kind: 'linux-self-hosted', maxConcurrent: 6 }),
  egress: 'allow-all',
})

export default defineEval({ environment: capped, task: async () => {} })
