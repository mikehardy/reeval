import { defineConfig } from 'reeval'
import { fakeAgent } from 'reeval/agent'
import { boat } from 'reeval/provider/boat'
import { daytona } from 'reeval/provider/daytona'
import { docker } from 'reeval/sandbox'

const useDaytona = process.env.REEVAL_TEST_PROVIDER === 'daytona'

export default defineConfig({
  include: ['evals/**/*.eval.ts', '!evals/deny.eval.ts'],
  agents: fakeAgent(),
  sandbox: docker({ from: 'node:24-bookworm', maxConcurrent: 2 }),
  provider: useDaytona ? daytona({ size: 'large' }) : boat(),
  ...(useDaytona ? { egress: 'allow-all' as const } : {}),
})
