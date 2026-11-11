import { evaluate, expect } from 'reeval'

// Prompt is fixed (RM-D3). Checks are deterministic and do not grade the wording (RM-D8).
evaluate('names its model', { tags: ['demo', 'heartbeat'] }, async (c) => {
  const turn = await c.send('Tell me your model name')
  expect(turn.text?.length ?? 0).toBeGreaterThan(0)
})
