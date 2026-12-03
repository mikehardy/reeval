// Results: one eval per outcome against its target: a pass, an EvalError with its meta, a mean
// score under its threshold with a judge grader, a throw on a target that doesn't block, an infra
// error, and two skipped evals (one `skip: 'todo'`).
import { allPass, defineEval } from 'reeval'
import { fakeAgent } from 'reeval/agent'

export default defineEval({
  agents: fakeAgent({ id: 'broken', failWith: 'the fake sandbox fell over' }),
  gate: allPass(),
  task: async (c) => void (await c.send('Write greet.js.')),
})
