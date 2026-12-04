// CLI command handler for `reeval sessions` and its subcommands (`init`, `uninstall`, `to-eval`, `_hook`).
import type { Flags } from '../cli-spec.ts'
import { UsageError } from '../errors.ts'
import { fromCwd } from '../ids.ts'
import { runHookFailOpen } from './hook.ts'
import {
  formatInitOutput,
  formatUninstallOutput,
  initSessionHooks,
  parseAgentSelection,
  promptSessionAgents,
  uninstallSessionHooks,
} from './init.ts'
import { resolveWorktreeRoot } from './paths.ts'
import { buildSessionsReport, formatSessionsMarkdown, formatSessionsReport } from './report.ts'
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
  stdin?: NodeJS.ReadStream
  stdout?: NodeJS.WriteStream
  /** Injectable prompt hook for tests; defaults to `@clack/prompts` multiselect on TTY. */
  promptAgents?: (
    repoRoot: string,
    action: 'install' | 'remove',
  ) => Promise<SessionHarness[] | null>
  /** Injectable TUI launcher for tests; defaults to the live Ink TUI. */
  launchTui?: (options: {
    cwd: string
    sinceIso?: string
    sinceLabel?: string
    harness?: SessionHarness
    specRef?: string
    stdout?: NodeJS.WriteStream
    stdin?: NodeJS.ReadStream
  }) => Promise<number>
}

/** Whether `reeval sessions` should launch the interactive live TUI. */
export function shouldUseSessionsTui(
  flags: Pick<Flags, 'plain' | 'no-interactive' | 'markdown' | 'json'>,
  isTTY: boolean,
): boolean {
  return isTTY && !flags.plain && !flags['no-interactive'] && !flags.markdown && !flags.json
}

export async function sessionsCommand(
  flags: Flags,
  args: string[],
  io: SessionsIo,
): Promise<number> {
  const [sub, ...rest] = args
  if (!sub) return runSessionsView(flags, io)
  if (sub === 'init') return runInit(flags, io)
  if (sub === 'uninstall') return runUninstall(flags, io)
  if (sub === 'to-eval') return runToEval(flags, rest, io)
  if (sub === '_hook') return runHookFailOpen(rest[0], rest[1])
  throw new UsageError(
    `Unknown command "sessions ${sub}". Use reeval sessions, or reeval sessions init, uninstall or to-eval.`,
  )
}

async function resolveSelectedHarnesses(
  flags: Flags,
  io: SessionsIo,
  action: 'install' | 'remove',
): Promise<SessionHarness[] | null> {
  const explicit = parseAgentSelection({
    ...(flags.agent ? { agents: flags.agent } : {}),
    all: !!flags.all,
    claudeCode: !!flags['claude-code'],
    cursor: !!flags.cursor,
  })
  if (explicit) return explicit

  const isTTY = Boolean(io.stdin?.isTTY && io.stdout?.isTTY)
  if (isTTY && !flags.yes && !flags.json) {
    const repoRoot = resolveWorktreeRoot(io.cwd)
    const prompt = io.promptAgents ?? promptSessionAgents
    return prompt(repoRoot, action)
  }

  return [...SESSION_HARNESSES]
}

async function runInit(flags: Flags, io: SessionsIo): Promise<number> {
  const harnesses = await resolveSelectedHarnesses(flags, io, 'install')
  if (!harnesses || harnesses.length === 0) return 0
  const result = initSessionHooks({
    cwd: io.cwd,
    harnesses,
    dryRun: !!flags['dry-run'],
  })
  io.out(flags.json ? JSON.stringify(result, null, 2) : formatInitOutput(result))
  return 0
}

async function runUninstall(flags: Flags, io: SessionsIo): Promise<number> {
  const harnesses = await resolveSelectedHarnesses(flags, io, 'remove')
  if (!harnesses || harnesses.length === 0) return 0
  const result = uninstallSessionHooks({
    cwd: io.cwd,
    harnesses,
    dryRun: !!flags['dry-run'],
  })
  io.out(flags.json ? JSON.stringify(result, null, 2) : formatUninstallOutput(result))
  return 0
}

async function runSessionsView(flags: Flags, io: SessionsIo): Promise<number> {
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

  const isTTY = Boolean(io.stdout?.isTTY && io.stdin?.isTTY)
  if (shouldUseSessionsTui(flags, isTTY)) {
    const launch = io.launchTui ?? (await import('./tui.ts')).runSessionsTui
    return launch({
      cwd: io.cwd,
      ...(sinceIso ? { sinceIso, sinceLabel: flags.since } : {}),
      ...(harness ? { harness } : {}),
      ...(flags.spec ? { specRef: flags.spec } : {}),
      ...(io.stdout ? { stdout: io.stdout } : {}),
      ...(io.stdin ? { stdin: io.stdin } : {}),
    })
  }

  const verbose = Boolean(flags.verbose?.length)
  const report = buildSessionsReport({
    cwd: io.cwd,
    ...(sinceIso ? { sinceIso, sinceLabel: flags.since } : {}),
    ...(harness ? { harness } : {}),
    ...(flags.spec ? { specRef: flags.spec } : {}),
    verbose,
  })
  if (flags.json) {
    io.out(JSON.stringify(report, null, 2))
  } else if (flags.markdown) {
    io.out(formatSessionsMarkdown(report, { verbose }))
  } else {
    io.out(formatSessionsReport(report, { verbose }))
  }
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
