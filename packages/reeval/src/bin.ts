#!/usr/bin/env node
// dist/cli.js, the `reeval` executable. `reeval __worker` is how the engine starts a worker for an eval
// file (engine/pool.ts), so a compiled reeval can start its own; anything else is the CLI.
import module from 'node:module'
import { takeSecretsFile } from './secrets-file-take.ts'
import { pinStartEnv } from './startup.ts'

// V8's code cache makes coverage of the functions it restores less precise.
if (!process.env.NODE_V8_COVERAGE) module.enableCompileCache?.()
pinStartEnv()
const isSessionHook =
  process.argv[2] === 'sessions' &&
  process.argv[3] === '_hook' &&
  !process.argv.includes('--help') &&
  !process.argv.includes('-h') &&
  !process.argv.includes('--version')
if (process.argv[2] === '__worker') await import('./engine/worker-entry.ts')
else if (isSessionHook) await import('./sessions/hook-entry.ts')
else {
  takeSecretsFile()
  await import('./cli.ts')
}
