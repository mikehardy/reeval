// CLI command handler for `reeval sessions <init|report|to-eval|_hook>`.
import type { Flags } from '../cli-spec.ts'
import { UsageError } from '../errors.ts'
import { fromCwd } from '../ids.ts'
import { runHookFailOpen } from './hook.ts'
import { formatInitOutput, initSessionHooks } from './init.ts'
import { buildSessionsReport, formatSessionsReport } from './report.ts'
import { generateSessionEval } from './to-eval.ts'
import { isSessionHarness, SESSION_HARNESSES, type SessionHarness } from './types.ts'

/** Parses `--since`: `7d`, `12h`, `2w` or `90m`, in milliseconds. */
function sinceMs(value: string): number {
  const match = /^(\d+(?:\.\d+)?)(m|h|d|w)$/.exec(value.trim())
  const unit = { m: 60_000, h: 3_600_000, d: 86_400_000, w: 7 * 86_400_000 }
  const ms = match ? Number(match[1]) * unit[match[2] as keyof typeof unit] : 0
  if (!(ms > 0 && Number.isFinite(ms))) {
    throw new UsageError(`--since takes a duration such as 7d, 12h or 2w (got "${value}")`)
  }
  return ms
}

export type SessionsIo = {
  out: (text: string) => void
  cwd: string
}

export async function sessionsCommand(
  flags: Flags,
  args: string[],
  io: SessionsIo,
): Promise<number> {
  const [sub, ...rest] = args
  if (sub === 'init') return runInit(flags, io)
  if (sub === 'report') return runReport(flags, io)
  if (sub === 'to-eval') return runToEval(flags, rest, io)
  if (sub === '_hook') return runHookFailOpen(rest[0], rest[1])
  throw new UsageError(
    `Unknown command "sessions ${sub ?? ''}". Did you mean reeval sessions init, report or to-eval?`,
  )
}

function runInit(flags: Flags, io: SessionsIo): number {
  const harnesses: SessionHarness[] = []
  if (flags['claude-code']) harnesses.push('claude-code')
  if (flags.cursor) harnesses.push('cursor')
  const result = initSessionHooks({
    cwd: io.cwd,
    ...(harnesses.length ? { harnesses } : {}),
    dryRun: !!flags['dry-run'],
  })
  io.out(flags.json ? JSON.stringify(result, null, 2) : formatInitOutput(result))
  return 0
}

function runReport(flags: Flags, io: SessionsIo): number {
  let harness: SessionHarness | undefined
  if (flags.harness !== undefined) {
    if (!isSessionHarness(flags.harness)) {
      throw new UsageError(
        `--harness must be one of ${SESSION_HARNESSES.join(', ')} (got ${flags.harness})`,
      )
    }
    harness = flags.harness
  }

  let sinceIso: string | undefined
  if (flags.since !== undefined) {
    const ms = sinceMs(flags.since)
    sinceIso = new Date(Date.now() - ms).toISOString()
  }

  const report = buildSessionsReport({
    cwd: io.cwd,
    ...(sinceIso ? { sinceIso, sinceLabel: flags.since } : {}),
    ...(harness ? { harness } : {}),
    ...(flags.spec ? { specRef: flags.spec } : {}),
  })
  io.out(flags.json ? JSON.stringify(report, null, 2) : formatSessionsReport(report))
  return 0
}

function runToEval(flags: Flags, args: string[], io: SessionsIo): number {
  const sessionRef = args[0]
  if (!sessionRef) {
    throw new UsageError('reeval sessions to-eval requires a <session-id> argument.')
  }
  const result = generateSessionEval({
    cwd: io.cwd,
    sessionRef,
    ...(flags.out ? { out: flags.out } : {}),
    force: !!flags.force,
    dryRun: !!flags['dry-run'],
  })
  if (result.dryRun) {
    io.out(result.source.trimEnd())
  } else {
    io.out(
      [
        `Wrote ${fromCwd(result.outPath)} from session ${result.sessionId}`,
        `  Touched files: ${result.touchedFiles.length}  |  Validation commands: ${result.validationCommands.length}`,
      ].join('\n'),
    )
  }
  return 0
}
