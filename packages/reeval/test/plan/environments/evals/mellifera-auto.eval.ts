import { defineEnvironment, defineEval } from 'reeval'
import { mellifera } from 'reeval/internal/mellifera'

/** Auto known-hosts / requester-key paths: no host-file placeholders; safe without a key at plan. */
const linux = defineEnvironment('auto', {
  sandbox: mellifera({ kind: 'linux-self-hosted' }),
  egress: 'allow-all',
})

export default defineEval({ environment: linux, task: async () => {} })
