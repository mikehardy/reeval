import { allPass, defineEnvironment, defineEval } from 'reeval'

const base = defineEnvironment('base', { env: { MODE: 'base' } })
const skilled = base.extend('skilled', { env: { MODE: 'skilled' } })

// The gate applies to the variant; the baseline only reports.
export default defineEval({
  compare: { baseline: base, variants: [skilled] },
  gate: allPass(),
  minScore: 0.8,
  trials: 2,
  task: async () => {},
})
