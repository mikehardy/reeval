import { defineEnvironment, defineEval } from 'reeval'
import { hasFile } from 'reeval/graders'

const plain = defineEnvironment('plain', {})
const withHouseGreeting = defineEnvironment('with-house-greeting', ({ skill }) => ({
  skills: [skill.local('../skills/house-greeting')],
}))

// Both environments write greet.js, so the first pairwise question has pairs and the second fails at
// the model; the third is a freeform eval-level question. One grader is named and one keeps its
// default name. Two values are observed.
export default defineEval({
  compare: { baseline: plain, variants: [withHouseGreeting] },
  questions: [
    { question: 'Which greeting reads more like our house style?', pairwise: true },
    { question: 'Which greeting handles a missing name?', pairwise: true },
    'How did the agent pick its greeting?',
  ],
  graders: [hasFile('greet.js', { name: 'writes-greet.js' }), hasFile('greet.js', /=>/)],
  task: async (c) => {
    await c.send('Write greet.js that greets in our house style.')
    const greet = (await c.readFile('greet.js')) ?? ''
    c.observe('greeting', greet.includes('Ahoy') ? 'ahoy' : 'hello')
    c.observe('lines', greet.split('\n').length)
  },
})
