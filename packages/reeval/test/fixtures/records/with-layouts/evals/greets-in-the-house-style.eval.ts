import { allPass, defineEnvironment, defineEval } from 'reeval'
import { hasFile, succeeded } from 'reeval/graders'

const plain = defineEnvironment('plain', {})
const withSkill = defineEnvironment('with-skill', ({ skill }) => ({
  skills: [skill.local('../skills/house-greeting')],
}))
const withDoc = defineEnvironment('with-doc', {
  files: { 'docs/house-style.md': 'Our house greeting is "Ahoy, <name>!".\n' },
})

// Measure a change: the skill helps, the doc makes no difference, and with 4 trials a side the
// effort table prints because the eval failed. The second eval's skill makes it worse; the
// third has 1 trial a side, so its effect can't be told yet.
export default defineEval({
  gate: allPass(),
  trials: 4,
  compare: { baseline: plain, variants: [withSkill, withDoc] },
  graders: [
    hasFile('greet.js', { name: 'writes-greet-js' }),
    succeeded('house greeting', { required: true }),
    succeeded('exclaims'),
  ],
  task: async (c) => {
    await c.send('Write greet.js that greets in our house style.')
    const house = await c.exec('grep -q Ahoy greet.js', { label: 'house greeting' })
    if (house.exitCode === 0) await c.exec('grep -q "!" greet.js', { label: 'exclaims' })
  },
})
