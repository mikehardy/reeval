import { defineEval } from 'reeval'

// Prompt is fixed (RM-D3). Checks are deterministic and do not grade the wording (RM-D8).
export default defineEval({
  tags: ['demo', 'heartbeat'],
  task: async (c) => {
    const turn = await c.send('Tell me your model name')
    if ((turn.text?.length ?? 0) <= 0) throw new Error('expected a non-empty model name reply')
  },
})
