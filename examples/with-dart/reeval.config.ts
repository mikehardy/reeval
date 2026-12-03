import { readFileSync } from 'node:fs'
import { defineConfig } from 'reeval'
import { fakeAgent } from 'reeval/agent'
import { boat } from 'reeval/provider/boat'
import { daytona } from 'reeval/provider/daytona'
import { realAgent } from '../agents.ts'

const fakeFile = (path: string) =>
  readFileSync(new URL(`./fake-agent/${path}`, import.meta.url), 'utf8')

const preset =
  process.env.REEVAL_AGENT === 'boat'
    ? { provider: boat() }
    : process.env.REEVAL_AGENT === 'daytona'
      ? { provider: daytona(), egress: 'allow-all' as const }
      : realAgent()

export default defineConfig({
  include: ['*.eval.ts'],
  // A scripted agent that copies ./fake-agent's files into the workspace. The environment's
  // sandbox still applies, so even the fake agent runs in the Dart image.
  agents: fakeAgent({
    files: {
      'fizzbuzz.dart': fakeFile('fizzbuzz.dart'),
      'fizzbuzz_test.dart': fakeFile('fizzbuzz_test.dart'),
    },
    text: 'I wrote fizzbuzz.dart and its checks in fizzbuzz_test.dart.',
  }),
  ...preset,
})
