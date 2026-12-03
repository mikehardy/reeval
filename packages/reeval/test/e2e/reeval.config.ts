import { allPass, defineConfig } from 'reeval'
import {
  antigravity,
  claudeCode,
  codex,
  cursor,
  fakeAgent,
  fx,
  goose,
  grokBuild,
  opencode,
  pi,
} from 'reeval/agent'

// The CLI end to end on a real agent: e2e-real.test.ts records two runs of this one eval and
// reads them back with compare, query, history and the studio's run view. Same rows as the contract
// (REEVAL_CONTRACT_HARNESS, REEVAL_CONTRACT_MODEL); without one, the scripted fake agent.
const model = process.env.REEVAL_CONTRACT_MODEL ?? ''
const harness = () => {
  switch (process.env.REEVAL_CONTRACT_HARNESS) {
    case 'cursor':
      // fast=false: the standard-priced variant, pinned though it is the default.
      return cursor({ model, params: { fast: 'false' } })
    case 'antigravity':
      return antigravity({ model })
    case 'claude-code':
      return claudeCode({ model })
    case 'opencode':
      return opencode({ model })
    case 'goose':
      return goose({ model })
    case 'pi':
      return pi({ model })
    case 'codex':
      return codex({ model })
    case 'grok-build':
      return grokBuild({ model })
    case 'fx':
      return fx({ model })
    default:
      return fakeAgent({ script: [[{ write: { 'hello.txt': 'hello from reeval\n' } }]] })
  }
}

export default defineConfig({
  agents: harness(),
  gate: allPass(),
  trials: 1,
  timeout: '4m',
  budget: { trials: 1 },
  // The eval passes, and the studio's run view reads its recorded trajectory.
  history: { artifacts: 'all' },
})
