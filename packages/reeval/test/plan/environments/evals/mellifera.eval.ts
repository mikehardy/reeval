import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineEnvironment, evaluate } from 'reeval'
import { cursor, pi } from 'reeval/harness'
import { createMellifera } from 'reeval/sandbox/mellifera'

const here = dirname(fileURLToPath(import.meta.url))
const mellifera = createMellifera({
  knownHosts: { kind: 'file', path: join(here, 'known_hosts') },
  requesterKey: { kind: 'file', path: join(here, 'requester_key') },
})

const macos = defineEnvironment('macos', {
  sandbox: mellifera({ size: 'macos-self-hosted' }),
  egress: 'allow-all',
})
const linux = defineEnvironment('linux', {
  sandbox: mellifera({ size: 'linux-self-hosted' }),
  egress: 'allow-all',
})
const nested = defineEnvironment('nested', {
  sandbox: mellifera({ size: 'linux-nested-virt-self-hosted' }),
  egress: 'allow-all',
})
const capped = defineEnvironment('capped', {
  sandbox: mellifera({ size: 'linux-self-hosted', maxConcurrent: 6 }),
  egress: 'allow-all',
})
const team = defineEnvironment('team', {
  sandbox: createMellifera({
    knownHosts: { kind: 'file', path: join(here, 'known_hosts') },
    requesterKey: { kind: 'file', path: join(here, 'requester_key') },
    apiKey: { kind: 'secret', from: 'TEAM_MELLIFERA_API_KEY' },
  })({ size: 'linux-self-hosted' }),
  egress: 'allow-all',
})

evaluate('mellifera macos', { environments: macos }, async () => {})
evaluate('mellifera linux', { environments: linux }, async () => {})
evaluate('mellifera nested', { environments: nested }, async () => {})
evaluate('mellifera capped', { environments: capped }, async () => {})
evaluate('mellifera on a team key', { environments: team }, async () => {})
evaluate(
  'mellifera on real harnesses',
  {
    environments: linux,
    harnesses: [cursor({ model: 'composer-2.5' }), pi({ model: 'google/gemini-3.8-flash' })],
  },
  async () => {},
)
