// The weekly real-agent checks: `--suite smoke` from real.yml's `real agents (Cursor)` job and
// scripts/real-smoke.sh, and `--suite questions` under reeval.analysis.config.ts from
// test/questions-real.test.ts. `--suite ci` is where scripts/record-real-runs.sh records the
// real-agent runs, every contract leg's included.
import { allPass, defineConfig, defineSuite } from 'reeval'
import { s3 } from 'reeval/store/s3'
import { composer } from './evals/agents.ts'

export default defineConfig({
  include: ['evals/**/*.eval.ts'],
  agents: composer,
  // A miss fails the run, so the weekly smoke can fail.
  gate: allPass(),
  timeout: '15m',
  suites: [
    // The judge-free evals tagged smoke, once, on the cheap model.
    defineSuite('smoke', {
      maxTrials: 1,
      compare: false,
      agents: ['cursor:composer-2.5'],
      tags: ['smoke'],
      budget: { trials: 5, duration: '15m' },
    }),
    // evals/questions.eval.ts on Cursor and pi, 4 trials, its question answered by the
    // explain model.
    defineSuite('questions', { tags: ['questions'], budget: { trials: 4 } }),
    // The CI history on R2, kept indefinitely with every trial's debug data. The keys are
    // GitHub Actions secrets and the endpoint and bucket repository variables, set on the
    // recording step only.
    defineSuite('ci', {
      history: {
        store: s3({
          env: {
            accessKeyId: 'R2_ACCESS_KEY_ID',
            secretAccessKey: 'R2_SECRET_ACCESS_KEY',
            endpoint: 'R2_ENDPOINT',
            bucket: 'R2_BUCKET',
          },
        }),
        artifacts: 'all',
        debug: 'all',
      },
    }),
  ],
})
