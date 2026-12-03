import { defineConfig } from 'reeval'
import { fakeAgent } from 'reeval/agent'
import { boat, createBoat } from 'reeval/provider/boat'
import { createDaytona, daytona } from 'reeval/provider/daytona'
import { createVercel, vercel } from 'reeval/provider/vercel'

const providers = {
  boat: boat(),
  'boat-large': boat({ type: 'large', maxConcurrent: 4 }),
  'boat-pooled': createBoat({ prefix: 'team' })({ reuse: true, trialsPerMachine: 3 }),
  daytona: daytona(),
  'daytona-shared': createDaytona({ prefix: 'team' })({
    size: 'small',
    reuse: true,
    trialsPerMachine: 2,
  }),
  vercel: vercel({ vcpus: 4, region: 'iad1', failoverRegions: ['sfo1'] }),
  'vercel-pooled': createVercel({ prefix: 'team' })({
    vcpus: 4,
    reuse: true,
    trialsPerMachine: 2,
  }),
} as const

const chosen = process.env.REEVAL_TEST_PROVIDER as keyof typeof providers | undefined

export default defineConfig({
  include: ['evals/**/*.eval.ts', '!evals/deny.eval.ts'],
  agents: fakeAgent(),
  ...(chosen ? { provider: providers[chosen] } : {}),
})
