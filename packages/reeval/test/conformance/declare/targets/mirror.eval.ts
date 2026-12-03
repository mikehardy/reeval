import { allPass, anyPass } from 'reeval'
import { defineEnvironment, evaluate } from 'reeval/legacy'

const base = defineEnvironment('base', { env: { MODE: 'base' } })
const skilled = base.extend('skilled', { env: { MODE: 'skilled' } })

evaluate('best of', { trials: { bestOf: 3 }, gate: allPass(), minScore: 0.8 }, async () => {})
evaluate('capability reports', { trials: 3, minScore: 0.5 }, async () => {})
evaluate('capability', { trials: 3, gate: anyPass() }, async () => {})
evaluate(
  'cases regression',
  { cases: [{ key: 'chat' }, { key: 'rag' }], gate: allPass(), minScore: 0.8 },
  async () => {},
)
evaluate(
  'compare regression',
  {
    compare: { baseline: base, variants: [skilled] },
    gate: allPass(),
    minScore: 0.8,
    trials: 2,
  },
  async () => {},
)
evaluate(
  'compare reports',
  { compare: { baseline: base, variants: [skilled] }, trials: 4 },
  async () => {},
)
evaluate('reports', { trials: 3 }, async () => {})
