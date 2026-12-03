// Fast-path entry point for `reeval sessions _hook <claude-code|cursor> [event]`.
// Loaded directly from `src/bin.ts` without importing commander, the eval engine, or sandboxes.
import { runHookFailOpen } from './hook.ts'

const harness = process.argv[4]
const event = process.argv[5]

try {
  await runHookFailOpen(harness, event)
} catch {
  // Always fail open.
}
process.exitCode = 0
