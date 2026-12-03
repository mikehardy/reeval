// `reeval explain [run] [--vs base] [--eval filter]`: a digest of the run's facts, one structured call,
// validation, then the cache (always), the run's history folder (with --save) and the cloud's copy
// of the run (with --save --push).
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { commandSummary } from '../cli-spec.ts'
import { studioUrl } from '../cloud-push.ts'
import { type CloudAuth, cloudAuth, cloudUrl } from '../cloud-run.ts'
import { allRuns, CommandError, lines, reachability } from '../commands.ts'
import { UsageError } from '../errors.ts'
import { openHistoryDb } from '../history/db.ts'
import { readRecord, runDir, scratchDir } from '../history/files.ts'
import { author } from '../history/provenance.ts'
import { readReportInputs } from '../history/report-inputs.ts'
import { summaryFiles } from '../history/summary.ts'
import type { HistoryEntry } from '../history/types.ts'
import { pickBaseline, RefError, resolveRun } from '../history/views.ts'
import { fromCwd, sha256 } from '../ids.ts'
import { clip, fenced } from '../text.ts'
import type { ResolvedConfig } from '../types.ts'
import { EXPLAIN_PROMPT_VERSION, type ExplainScope, type Explanation } from '../view/explain.ts'
import {
  buildDigestKeepingDropped,
  type Digest,
  type DigestEvidence,
  digestChars,
  digestHash,
  RULES,
  type RunInput,
} from './digest.ts'
import { readCached, saveExplanation, writeCached } from './files.ts'
import {
  analysisModelName,
  callAnalysisModel,
  type ResolvedAnalysisModel,
  resolveAnalysisModel,
} from './model.ts'
import { analysisProblem, putAnalysis } from './push.ts'
import { renderMarkdown, renderText } from './render.ts'
import { SYSTEM_PROMPT } from './schema.ts'
import { validateAnalysis } from './validate.ts'

export type ExplainFlags = {
  json?: boolean
  md?: boolean
  vs?: string
  eval?: string
  save?: boolean
  push?: boolean
  context?: boolean
  'dry-run'?: boolean
  'no-cache'?: boolean
}

type Ctx = {
  config: ResolvedConfig
  flags: ExplainFlags
  out: (s: string) => void
  err: (s: string) => void
}

async function load(config: ResolvedConfig, entry: HistoryEntry): Promise<RunInput> {
  const dir = entry.recorded ? config.history.dir : scratchDir(config.root)
  const path = join(dir, `${entry.runId}.json`)
  const bytes = await readFile(path)
  return { record: await readRecord(path), dir, bytes }
}

/** The model's input: the project's own instructions, which set the question, then the digest as JSON. */
export const promptOf = (d: Digest) =>
  `${d.instructions ? `PROJECT INSTRUCTIONS (the question this analysis answers): ${d.instructions}\n\n` : ''}DIGEST:\n${JSON.stringify(d)}`

/** `--context`: the same digest and rules, for the user's own coding agent. */
export function contextMarkdown(d: Digest, head: string, base: string | null): string {
  return [
    `# reeval analysis context: ${head}${base ? ` vs ${base}` : ''}`,
    '',
    'Analyze this reeval run for the engineer who wrote the evals. The digest below holds facts reeval computed (F…), evidence excerpts (E…, trajectory lines as L<n>) and the trials table. Cite those ids for every claim, keep to the verdicts in the facts, and suggest at most 5 concrete actions, each verified with a reeval command from the CLI list.',
    '',
    ...(d.frame === 'study'
      ? [
          "This run is a study: no eval's target can fail the run, so it measures how the environments differ. Failing trials are data, not a failed gate.",
          '',
        ]
      : []),
    ...(d.instructions
      ? ['## Project instructions (the question this analysis answers)', '', d.instructions, '']
      : []),
    '## How reeval decided each verdict',
    '',
    ...RULES.map((r) => `- ${r}`),
    '',
    '## Instructions reeval gives its own analysis model',
    '',
    SYSTEM_PROMPT,
    '',
    '## reeval CLI (verify commands must be one of these)',
    '',
    ...commandSummary().map((c) => `- \`${c}\``),
    '',
    '## To dig further',
    '',
    '- `reeval query effort`, `reeval query factor_effects`, `reeval query skill_reads`, `reeval query flaky_cells`, `reeval query drift`',
    `- \`reeval query "SELECT line, tool, target FROM tool_calls WHERE trial_key = '<key>'"\`: a trial's tool calls`,
    "- `reeval show <run> --json`: the whole record; trajectories are under the run's artifact folder",
    '',
    '## Digest',
    '',
    ...fenced([JSON.stringify(d, null, 1)], 'json'),
    '',
  ].join('\n')
}

function citedSummary(d: Digest, cites: string[]): Record<string, string> {
  const out: Record<string, string> = {}
  for (const c of cites) {
    const fact = d.facts.find((f) => f.id === c)
    const evidence = d.evidence.find((e) => e.id === c || c.startsWith(`${e.id}:`))
    const trial = d.trials[c.replace(/:exec\d+$/, '')]
    if (fact) {
      const { id: _id, ...rest } = fact
      out[c] = clip(JSON.stringify(rest), 400)
    } else if (evidence) {
      const line = /:L(\d+)$/.exec(c)
      out[c] = line
        ? clip(evidence.lines.find((l) => l.startsWith(`L${line[1]} `)) ?? evidence.ref, 400)
        : `${evidence.ref}: ${evidence.why}`
    } else if (trial) {
      out[c] =
        `${trial.runId} · ${trial.trial} · ${trial.outcome} · ${trial.tools} tool calls${trial.checks ? ` · checks ${trial.checks}` : ''}`
    }
  }
  return out
}

/** A run's digest, ready for the model. */
export type PreparedAnalysis = {
  head: HistoryEntry
  base: HistoryEntry | null
  headRun: RunInput
  baseRun: RunInput | null
  digest: Digest
  /** Evidence dropped from the digest to fit its cap, whole. */
  dropped: DigestEvidence[]
  tables: string[]
  scope: ExplainScope
  /** The explain model's name as the cache key has it: `fake`, or `none` when there's none. */
  modelName: string
  /** The cache key: `.reeval/explain/<key>.json`. */
  key: string
}

/** The run `reeval explain` compares `head` with when `--vs` is omitted: its nearest recorded ancestor. */
export async function defaultBase(
  config: ResolvedConfig,
  entries: HistoryEntry[],
  head: HistoryEntry,
): Promise<HistoryEntry | null> {
  const reach = await reachability(config.root, [head.git?.sha])
  const from = head.git && (!reach || reach.has(head.git.sha)) ? head.git.sha : 'HEAD'
  const ancestry = await lines(config.root, ['rev-list', '--max-count=5000', from])
  return pickBaseline(
    entries.filter((e) => e.recorded && e.runId !== head.runId),
    head,
    ancestry,
  )
}

/** Reads the runs and builds the digest and its cache key; no model call. */
export async function prepareAnalysis(
  config: ResolvedConfig,
  head: HistoryEntry,
  base: HistoryEntry | null,
  evalFilter: string | null,
): Promise<PreparedAnalysis> {
  const headRun = await load(config, head)
  const baseRun = base ? await load(config, base) : null
  const db = await openHistoryDb(config.root, config.history.dir)
  let built: { digest: Digest; dropped: DigestEvidence[] }
  let tables: string[]
  try {
    built = await buildDigestKeepingDropped({
      head: headRun,
      base: baseRun,
      evalFilter,
      db,
      maxChars: config.explain.maxInputTokens * 4,
      ...(config.explain.instructions ? { instructions: config.explain.instructions } : {}),
    })
    tables = db.schema().map((o) => o.name)
  } finally {
    db.close()
  }
  const modelName = (() => {
    try {
      const m = analysisModelName(config)
      return typeof m === 'string' ? m : 'fake'
    } catch {
      return 'none'
    }
  })()
  const scope = {
    kind: 'run' as const,
    head: head.runId,
    base: base?.runId ?? null,
    evals: evalFilter,
  }
  const key = sha256(
    JSON.stringify({
      scope,
      hash: digestHash(built.digest),
      prompt: EXPLAIN_PROMPT_VERSION,
      model: modelName,
    }),
  ).replace(/^sha256:/, '')
  return { head, base, headRun, baseRun, ...built, tables, scope, modelName, key }
}

/** What a model read with tools beyond the digest: evidence it may cite, and the reads as prompt text. */
export type ToolReads = { evidence: DigestEvidence[]; text: string }

const docBase = async (config: ResolvedConfig, p: PreparedAnalysis) => ({
  kind: 'reeval-explain' as const,
  schemaVersion: 3 as const,
  scope: p.scope,
  anchor: p.head.runId,
  inputs: {
    records: [p.baseRun, p.headRun].flatMap((r) =>
      r ? [{ runId: r.record.runId, sha256: sha256(r.bytes) }] : [],
    ),
    digestVersion: p.digest.digestVersion,
    digestHash: digestHash(p.digest),
  },
  promptVersion: EXPLAIN_PROMPT_VERSION,
  author: await author(config.root),
})

/** One structured call on the prepared digest (and what tools read), validated: the document the cache holds. */
export async function explainDigest(
  config: ResolvedConfig,
  p: PreparedAnalysis,
  model: ResolvedAnalysisModel,
  reads?: ToolReads,
): Promise<Explanation> {
  // Evidence the tools read is cited and quoted like the digest's own.
  const seen = reads?.evidence.length
    ? { ...p.digest, evidence: [...p.digest.evidence, ...reads.evidence] }
    : p.digest
  const answer = await callAnalysisModel(
    model,
    seen,
    `${promptOf(p.digest)}${reads?.text ?? ''}`,
    config.explain.maxOutputTokens,
    config.file,
  )
  const evals = p.headRun.record.evals.map((e) => ({
    file: e.file,
    name: [...e.group, e.name].join(' '),
    id: e.id,
    tags: e.tags,
    cells: e.cells.map((c) => c.key),
  }))
  const { body, validation } = validateAnalysis(answer.output, seen, p.tables, evals)
  const cites = [
    ...body.whatHappened,
    ...body.results,
    ...body.why,
    ...body.anomalies,
    ...body.actions,
  ].flatMap((x) => x.cites)
  return {
    ...(await docBase(config, p)),
    model: model.name,
    resolvedModel: answer.resolvedModel,
    route: model.route,
    usage: answer.usage,
    latencyMs: answer.latencyMs,
    createdAt: new Date().toISOString(),
    validation,
    explain: body,
    trials: Object.fromEntries(
      Object.entries(p.digest.trials).map(([id, a]) => [
        id,
        { runId: a.runId, evalSlug: a.evalSlug, trial: a.trial },
      ]),
    ),
    cited: citedSummary(seen, [...new Set(cites)]),
  }
}

/** The platform `--push` uploads to, with the stored sign-in; exit 2 when signed out. */
async function signedIn(): Promise<{ base: URL; auth: CloudAuth }> {
  const base = cloudUrl()
  const auth = await cloudAuth(base)
  if (!auth.headers.authorization) {
    throw new UsageError(`reeval explain --push needs you signed in: ${auth.refused}`)
  }
  return { base, auth }
}

export async function explainCommand(ctx: Ctx, args: string[]): Promise<number> {
  const { config, flags } = ctx
  if (flags.json && flags.md) throw new UsageError('reeval explain takes --json or --md, not both')
  if (flags.context && flags.save) {
    throw new UsageError('reeval explain --context makes no analysis to save; drop --save')
  }
  if (flags.push && !flags.save) {
    throw new UsageError(
      'reeval explain --push uploads the analysis --save writes: pass --save --push',
    )
  }
  if (flags.save && config.history.store.kind !== 'local') {
    throw new UsageError(
      `reeval explain --save writes into a local() history, and history.store in ${config.file} keeps runs in ${config.history.store.name}. Drop --save: the explanation is still kept in .reeval/explain.`,
    )
  }
  const entries = await allRuns(config)
  let evalFilter = flags.eval ?? null
  let head: HistoryEntry
  try {
    head = resolveRun(entries, args[0] ?? 'latest')
  } catch (error) {
    const needle = args[0]?.toLowerCase()
    const latest = entries.at(-1)
    if (
      !(error instanceof RefError) ||
      !needle ||
      !latest?.evals.some((e) => e.id.toLowerCase().includes(needle))
    ) {
      throw error
    }
    evalFilter ??= args[0] as string
    head = latest
  }
  const base =
    flags.vs === 'none'
      ? null
      : flags.vs
        ? resolveRun(entries, flags.vs)
        : await defaultBase(config, entries, head)
  if (base?.runId === head.runId) throw new UsageError('reeval explain --vs names the run itself')
  if (flags.save && !head.recorded) {
    throw new CommandError(
      `${head.runId} isn't recorded, so there's no history folder to save into. Run reeval record ${head.runId} first, then reeval explain ${head.runId} --save.`,
    )
  }
  const cloud = flags.push && !flags.context && !flags['dry-run'] ? await signedIn() : null
  // Fail on a missing model or key before any work, unless no call is coming.
  const model = flags.context || flags['dry-run'] ? null : resolveAnalysisModel(config)

  const prepared = await prepareAnalysis(config, head, base, evalFilter)
  const { digest, key, modelName } = prepared
  if (evalFilter && digest.setup.evals.length === 0) {
    throw new UsageError(`No eval in ${head.runId} matches "${evalFilter}"`)
  }
  if (flags.context) {
    ctx.out(contextMarkdown(digest, head.runId, base?.runId ?? null))
    return 0
  }

  const cached = flags['no-cache'] ? null : await readCached(config.root, key)
  if (flags['dry-run']) {
    const chars = digestChars(digest)
    ctx.out(
      [
        `digest ${head.runId}${base ? ` vs ${base.runId}` : ''}: ${digest.facts.length} facts, ${digest.evidence.length} evidence items${digest.dropped.length ? ` (${digest.dropped.length} dropped to fit)` : ''}, ${Object.keys(digest.trials).length} trials`,
        `size ${chars} characters ≈ ${Math.ceil(chars / 4)} tokens (cap ${config.explain.maxInputTokens} in, ${config.explain.maxOutputTokens} out)`,
        `model ${modelName} · ${EXPLAIN_PROMPT_VERSION} · cache ${cached ? 'hit' : 'miss'} (.reeval/explain/${key}.json)`,
      ].join('\n'),
    )
    return 0
  }

  let doc: Explanation
  if (cached) {
    doc = cached
    ctx.err(
      `cached explanation from ${cached.createdAt} (.reeval/explain/${key}.json); --no-cache calls the model again`,
    )
  } else {
    const resolved = model ?? resolveAnalysisModel(config)
    ctx.err(`explaining ${head.runId}${base ? ` vs ${base.runId}` : ''} with ${resolved.name}…`)
    doc = await explainDigest(config, prepared, resolved)
    await writeCached(config.root, key, doc)
  }
  if (flags.save) {
    const saved = await saveExplanation(config.history.dir, doc, key, renderMarkdown(doc))
    ctx.err(`saved ${saved.map((p) => fromCwd(p)).join(' and ')}. Commit them with git.`)
    // Re-render the archived summary so explanation claims appear in summary.md and report.json.
    const artifactDir = runDir(config.history.dir, head.runId)
    const record = await readRecord(join(config.history.dir, `${head.runId}.json`)).catch(
      () => null,
    )
    if (record) {
      const { writeFile } = await import('node:fs/promises')
      const inputs = await readReportInputs(artifactDir, record)
      for (const [name, bytes] of summaryFiles(record, { ...inputs, explanation: doc })) {
        await writeFile(join(artifactDir, name), bytes)
      }
    }
    if (cloud) {
      const json = saved[0] as string
      const bytes = await readFile(json)
      const problem = analysisProblem(bytes, fromCwd(json), head.runId)
      if (problem) throw new CommandError(`Refusing to push the explanation: ${problem}`)
      await putAnalysis(cloud.base, cloud.auth, head.runId, bytes)
      ctx.err(`pushed it to the cloud studio: ${studioUrl(cloud, head.runId).href}`)
    }
  }
  ctx.out(
    flags.json ? JSON.stringify(doc, null, 2) : flags.md ? renderMarkdown(doc) : renderText(doc),
  )
  return 0
}
