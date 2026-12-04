import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineEnvironment, defineEval } from 'reeval'
import { createMellifera } from 'reeval/internal/mellifera'

const here = dirname(fileURLToPath(import.meta.url))
const mellifera = createMellifera({
  knownHosts: { kind: 'file', path: join(here, 'known_hosts') },
  requesterKey: { kind: 'file', path: join(here, 'requester_key') },
})

const nested = defineEnvironment('nested', {
  sandbox: mellifera({ kind: 'linux-nested-virt-self-hosted' }),
  egress: 'allow-all',
})

export default defineEval({ environment: nested, task: async () => {} })
