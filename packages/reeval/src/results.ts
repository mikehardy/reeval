import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { type AssembleInput, assembleRun } from './history/assemble.ts'
import { scratchDir, type WrittenRun, writeRun } from './history/files.ts'
import { keptFacts, summaryFiles } from './history/summary.ts'
import type { FileRef, RunRecord } from './history/types.ts'
import { sha256 } from './ids.ts'
import { LocalEvalQuerySource } from './questions/local-source.ts'
import { type PlannedEvalQuestionCall, runEvalQuestions } from './questions/runner.ts'
import type { QuestionAnswer, QuestionTrace } from './questions/types.ts'
import { redactSecrets } from './redact.ts'
import type { ResolvedConfig } from './types.ts'
import { REMARKS_FILE, type RunRemarks } from './view/remarks.ts'

/** Where workers write raw per-eval records before the run is assembled. */
export const stagingDir = (root: string, runId: string) => join(root, '.reeval', 'staging', runId)

/**
 * The run's remarks, each marked with whether the run's output prints it, or null when it raised
 * none; they never stop the run being written.
 */
async function runRemarks(
  config: ResolvedConfig,
  record: RunRecord,
  verbose: boolean,
): Promise<RunRemarks | null> {
  try {
    const { remarksOf, remarksDoc } = await import('./remarks/index.ts')
    const { markPrinted } = await import('./ui/remarks.ts')
    const marked = markPrinted(await remarksOf(config, record), record.runId, verbose)
    return marked.length ? remarksDoc(record, marked) : null
  } catch (error) {
    process.stderr.write(`warning: no remarks for this run: ${(error as Error).message}\n`)
    return null
  }
}

function addQuestionTrace(
  artifacts: Map<string, Uint8Array>,
  evalSlug: string,
  n: number,
  trace: QuestionTrace,
): FileRef {
  const path = `${evalSlug}/questions/${n}.json`
  const bytes = Buffer.from(redactSecrets(`${JSON.stringify(trace, null, 2)}\n`))
  artifacts.set(path, bytes)
  return { path, sha256: sha256(bytes), bytes: bytes.length }
}

export type WriteScratchRunOptions = {
  plannedQuestions?: Map<string, PlannedEvalQuestionCall[]>
  questionSignal?: AbortSignal
  onQuestionAnswer?: (evalId: string, answer: QuestionAnswer) => void
  onQuestionsDone?: () => void
  landed?: () => void
}

/**
 * Assembles the run into `.reeval/runs/`, runs any eval-level questions over the assembled results,
 * writes redacted question traces, summary.md and remarks.json, then lands the run.
 */
export async function writeScratchRun(
  input: AssembleInput,
  options: (() => void) | WriteScratchRunOptions = {},
): Promise<WrittenRun & { record: RunRecord; remarks: RunRemarks | null }> {
  const opts: WriteScratchRunOptions = typeof options === 'function' ? { landed: options } : options
  const { record, artifacts, moves, copies } = await assembleRun(input)

  if (!input.interrupted && opts.plannedQuestions?.size) {
    for (const e of record.evals) {
      if (opts.questionSignal?.aborted) break
      if (e.answers?.length) continue
      const questions = opts.plannedQuestions.get(e.id)
      if (!questions?.length) continue
      if (!e.trials.some((t) => t.outcome !== 'skipped')) continue
      const source = LocalEvalQuerySource.fromAssembled(e, { artifacts, moves, copies })
      const asked = await runEvalQuestions({
        evalEntry: e,
        source,
        questions,
        maxOutputTokens: input.ctx.config.explain.maxOutputTokens,
        ...(opts.questionSignal ? { signal: opts.questionSignal } : {}),
        onAnswer: (answer) => opts.onQuestionAnswer?.(e.id, answer),
      })
      if (asked.length) {
        e.answers = asked.map(({ n, answer, trace }) => ({
          ...answer,
          trace: addQuestionTrace(artifacts, e.slug, n, trace),
        }))
      }
    }
    if (opts.questionSignal?.aborted) {
      record.status = 'interrupted'
    }
  }
  opts.onQuestionsDone?.()

  const remarks =
    input.interrupted || opts.questionSignal?.aborted
      ? null
      : await runRemarks(input.ctx.config, record, (input.ctx.verbosity ?? 0) > 0)
  if (remarks) artifacts.set(REMARKS_FILE, Buffer.from(`${JSON.stringify(remarks, null, 2)}\n`))
  const facts = keptFacts(record, artifacts)
  for (const [name, bytes] of summaryFiles(record, { remarks, facts })) artifacts.set(name, bytes)
  const scratch = scratchDir(input.ctx.config.root)
  const written = await writeRun(scratch, record, artifacts, moves, copies)
  opts.landed?.()
  await rm(input.ctx.stagingDir, { recursive: true, force: true })
  return { ...written, record, remarks }
}
