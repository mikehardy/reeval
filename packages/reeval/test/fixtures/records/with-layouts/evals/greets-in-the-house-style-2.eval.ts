import { defineEnvironment, defineEval } from 'reeval'
import { succeeded } from 'reeval/graders'

const plain = defineEnvironment('plain', {})
const withSkill = defineEnvironment('with-skill', ({ skill }) => ({
  skills: [skill.local('../skills/house-greeting')],
}))

// Cases on one cell: a row per case, the failing one with its checks. Cases with a change: the
// case outer, its environments inner, and the cases pooled into one effect.

export default defineEval({
  cases: [{ key: 'Ada' }, { key: 'Grace' }, { key: 'Linus' }, { key: 'Edsger' }],
  compare: { baseline: plain, variants: [withSkill] },
  graders: [succeeded('house greeting')],
  task: async (c, { key: name }) => {
    await c.send(`Write greet.js that greets ${name} in our house style.`)
    await c.exec('grep -q Ahoy greet.js', { label: 'house greeting' })
  },
})
