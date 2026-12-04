import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineEnvironment, defineEval } from 'reeval'
import { createMellifera } from 'reeval/internal/mellifera'

const here = dirname(fileURLToPath(import.meta.url))
const team = defineEnvironment('team', {
  sandbox: createMellifera({
    knownHosts: { kind: 'file', path: join(here, 'known_hosts') },
    requesterKey: { kind: 'file', path: join(here, 'requester_key') },
    apiKey: { kind: 'secret', from: 'TEAM_MELLIFERA_API_KEY' },
  })({ kind: 'linux-self-hosted' }),
  egress: 'allow-all',
})

export default defineEval({ environment: team, task: async () => {} })
