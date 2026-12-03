import { defineEnvironment, defineEval } from 'reeval'

const base = defineEnvironment('base', { env: { MODE: 'base' } })
const skilled = base.extend('skilled', { env: { MODE: 'skilled' } })

export default defineEval({
  compare: { baseline: base, variants: [skilled] },
  trials: 4,
  task: async () => {},
})
