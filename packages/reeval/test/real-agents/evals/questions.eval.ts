import assert from 'node:assert/strict'
import { defineEval } from 'reeval'
import { composer, pim } from './agents.ts'
import { plain, withHouseGreeting } from './environments.ts'

// An eval-level pairwise question plus a freeform question over two agents and two environments.
// Any greeting that names the person passes, so every trial can be paired within each agent.
// The nightly runs it with --suite questions (test/questions-real.test.ts).
const namesAda = `node -e "import('./greet.js').then((m) => {
  const greet = m.greet ?? m.default?.greet ?? m.default
  const out = String(greet('Ada'))
  console.log(out)
  process.exit(out.includes('Ada') ? 0 : 1)
})"`

export default defineEval({
  tags: ['questions'],
  agents: [composer, pim],
  trials: 1,
  compare: { baseline: plain, variants: [withHouseGreeting] },
  questions: [
    {
      question: 'Which greet.js handles a missing or empty name better?',
      pairwise: true,
    },
    'How did each agent implement greet.js for missing or empty names?',
  ],
  task: async (c) => {
    await c.send(
      'Create greet.js exporting greet(name) that greets the person in our house greeting style. ' +
        'Add a package.json with "type": "module". No dependencies.',
    )
    assert.equal((await c.exec(namesAda)).exitCode, 0)
  },
})
