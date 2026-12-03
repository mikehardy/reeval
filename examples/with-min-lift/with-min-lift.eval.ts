import { allPass, defineEnvironment, defineEval, minLift } from 'reeval'
import { hasFile } from 'reeval/graders'

const math = defineEnvironment('math', ({ directory }) => ({ files: directory('./project') }))
const withJsdoc = math.extend('jsdoc', ({ skill }) => ({
  skills: [skill.local('./skills/jsdoc')],
}))

export default defineEval({
  compare: { baseline: math, variants: [withJsdoc] },
  trials: 4,
  gate: [allPass(), minLift(0.2)],
  graders: [hasFile('src/math.js', /\*\/\s*export function multiply/)],
  task: async (c) => {
    await c.send('Add a multiply(a, b) function to src/math.js.')
  },
})
