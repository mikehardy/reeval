import type { ArtifactLevel, RunRecord, RunScope } from '../../history/types.ts'
import type { GateResult, GateSource, Outcome } from '../../types.ts'
import type { TrialFacts } from '../classify.ts'
import type { CompareStatus } from '../compare.ts'
import type { ActionKind, Confidence } from '../explain.ts'
import type { Remark } from '../remarks.ts'

type CompareCut = 'within' | 'across'

/** A displayed number: `value` for charts, `text` as every surface prints it (`461k`, `1m 05s`, `not reported`). */
export type Figure = { value: number | null; text: string }
/** `text`: `-42%`, `±0%`, `+50 pts`, `n/a`. */
export type Delta = { value: number | null; unit: 'pct' | 'pts'; text: string }
/** A 95% interval in the parent's unit. `text`: `+66 pts to +100 pts`. */
export type Interval = { lo: number; hi: number; text: string }
export type Spread = { n: number; median: Figure; q1: Figure; q3: Figure }
/** `text`: `12 of 12`. */
export type Count = { k: number; n: number; text: string }
/** `text`: `75%`. `interval` is Wilson's; null at n = 0. */
export type Rate = {
  k: number
  n: number
  rate: number | null
  text: string
  interval: Interval | null
}
/** `href` is the citation target (Section 2.10). */
export type TrialRef = {
  /** The display label, `A1..AN`, numbered over the evals the report covers. */
  id: string
  /** The trial's `TrialRecord.key`, the same in every report of its run. */
  key: string
  href: string
}
export type Fairness = 'clear' | 'within-noise' | 'too-few-trials'
export type MeasureKey =
  | 'tokens'
  | 'toolCalls'
  | 'turns'
  | 'costUsd'
  | 'agentMs'
  | 'filesChanged'
  | 'linesAdded'
  | 'linesRemoved'
export type MeasureCells = Record<MeasureKey, Spread | null>
export type EvalShape = 'task' | 'ab' | 'discoverability' | 'regression'

export type RunReport = {
  reportVersion: 6
  runId: string
  /** `evals.length === 1`: the eval is the `#` title and every block moves up one level. */
  single: boolean
  header: RunHeader
  /** Empty when clean; the block is then omitted. */
  integrity: IntegrityIssue[]
  rollup: ExecutiveRollup | null
  /** Empty unless `evals.length >= 2` and two or more harnesses ran. */
  roster: RosterRow[]
  evals: EvalSection[]
  /** From the analysis; empty without one. */
  actions: ReportClaim[]
  provenance: ProvenanceState
  trials: TrialIndexRow[]
}

export type RunTally = {
  /** Pass plus fail over gated cells: the pass-rate denominator. */
  counted: number
  passed: number
  failed: number
  /** Ungated cells (baselines by default), never in `counted`. */
  ungated: { passed: number; failed: number }
  infraError: number
  /** Of `infraError`: trials an unhandled turn error moved out of pass or fail. */
  reclassified: number
  skipped: number
}

export type RunHeader = {
  title: string
  status: RunRecord['status']
  startedAt: string
  author: string
  reeval: string
  suite: string | null
  /** Which runs this one is like-with-like with (`runScope`); unset in reports built before it. */
  scope?: RunScope
  /** Null when cells ran different counts. */
  trialsPerCell: number | null
  wall: Figure
  tally: RunTally
  /** `input + output + cacheRead + cacheWrite` (`totalTokens`); null when no trial reported usage. */
  tokens: { total: Figure; cacheRead: Figure } | null
  /** Null when no trial or judge call has a cost. */
  cost: {
    agent: Figure | null
    judge: Figure | null
    /** Labeled total when agent and judge are both present; else null. */
    total: Figure | null
    basis: 'reported' | 'estimated' | 'mixed'
  } | null
  /** `repo` is the basename of `git.remote`. */
  git: { sha: string; branch: string | null; dirty: boolean; repo: string | null } | null
}

export type IntegrityKind =
  | 'run-incomplete'
  | 'turn-error'
  | 'pre-satisfied'
  | 'fairness-floor'
  | 'served-model-drift'
  | 'unreported-usage'
  | 'prompt-confounded'
  | 'duplicate-environment'
  | 'baseline-never-passes'
  | 'dirty-worktree'

export type IntegrityIssue = {
  kind: IntegrityKind
  severity: 'error' | 'warn'
  /** One plain sentence that names the metric it affects. */
  text: string
  evalId: string | null
  cites: TrialRef[]
}

export type ExecutiveRollup = {
  /** `analysis.tldr`; null without an analysis. */
  lead: ReportClaim | null
  rows: Array<{
    evalId: string
    name: string
    anchor: string
    shapes: EvalShape[]
    /** `3 environments × 4 coding harnesses`. */
    design: string
    /** The eval's headline in one cell, in its native unit. */
    primary: string
    medianTokens: Figure
  }>
  /** Run-level analysis claims (no `evalId`). */
  findings: ReportClaim[]
}

export type RosterRow = {
  harness: string
  model: string | null
  effort: string | null
  servedModels: string[]
  gateway: string | null
  trials: number
}

/** One evaluated gate on an eval, carrying its source (`'eval'` or `'suite'`). */
export type ReportGate = {
  kind: GateResult['kind']
  /** Human-readable gate form, e.g. `allPass()`, `passRate(0.8)`, `minLift(0.2)`. */
  label: string
  /** Gate threshold (`rate` or `min`), or null for `allPass()` / `anyPass()`. */
  threshold: number | null
  /** Whether the eval declared the gate or a suite added it. */
  source: GateSource
  outcome: 'pass' | 'fail' | 'skipped'
  /** Observed rate or lift lower bound; null when skipped or uncounted. */
  actual: number | null
}

/** Structured agent identity on a cell or trial (`id`, `harness`, `model`). */
export type ReportAgent = {
  /** Agent label (e.g. `claude-code` or a named agent profile). */
  id: string
  /** Harness kind (e.g. `claude-code`, `cursor`, `codex`, `fake`). */
  harness: string
  /** Configured model id, or null when unset. */
  model: string | null
}

/** Per-cell pass, unbiased pass@k, pass^k, and passing/all-trial effort & cost metrics. */
export type ReportCellMetrics = {
  passRate: Figure
  passAtK: Record<string, Figure>
  passHatK: Figure
  steps: Figure
  passingSteps: Figure
  toolCalls: Figure
  passingToolCalls: Figure
  durationMs: Figure
  passingDurationMs: Figure
  costUsd: Figure
  costPerSuccess: Figure
}

/** One cell of an eval in the report: its agent, counts, and per-cell metrics. */
export type ReportCell = {
  key: string
  label: string
  role: 'baseline' | 'variant'
  agent: ReportAgent
  environment: string
  sandbox: string
  outcome: Outcome
  gated: boolean
  trials: number
  passed: number
  failed: number
  infraError: number
  skipped: number
  metrics: ReportCellMetrics
}

/** What a trial produced: its diff summary, recorded files, and named artifacts. */
export type ReportFinalState = {
  /** Lines exclude lockfiles; null counts print `not recorded`. */
  diff: { files: number; added: number | null; removed: number | null; text: string } | null
  files: {
    trajectory: string | null
    diff: string | null
    execs: string | null
    workspace: string | null
    questions: string[]
  }
  artifacts: Array<{ name: string; href: string }>
}

export type EvalSection = {
  /** `EvalEntry.key`. */
  id: string
  /** GFM slug of the eval's heading. */
  anchor: string
  /** Unique in the report; `<name> (<file>)` when two evals share a name. */
  name: string
  file: string
  shapes: EvalShape[]
  /** `3 prompts, 4 coding harnesses, 3 environments, 36 trials`. */
  design: string
  headline: EvalHeadline
  insights: ReportClaim[]
  /** Null on a check-free eval, whose first choice, judge, or measure block leads. */
  primary: TaskResults | VariantComparison | RegressionChanges | null
  choices: ChoiceBreakdown[]
  discovery: DiscoveryRate[]
  judgments: JudgmentBreakdown | null
  qualitative: QualitativeAnswers[]
  captures: CaptureGallery | null
  failures: FailureClusters | null
  /** Per-trial passing score threshold. */
  minScore: number
  /** Whether failing a gate fails the run. */
  gated: boolean
  /** Evaluated gates on this eval, each carrying its `source` (`'eval' | 'suite'`). */
  gates: ReportGate[]
  /** Per-cell pass, effort, and cost metrics. */
  cells: ReportCell[]
}

export type EnvironmentRef = { id: string; label: string }

export type EvalHeadline = {
  /** The eval's name: the heading above the headline. */
  task: string
  /** What differed (`Revised skill against the JS SDK baseline`); null on a task eval. */
  kicker: string | null
  fairness: Fairness
  primary: HeadlinePrimary
  /** Sample size, harness count, interval, and floor, as sentences. */
  foot: string
}

export type HeadlinePrimary =
  | {
      kind: 'pass-rate'
      rate: Rate
      assertions: number
      harnesses: number
      /** Product outcome noun: passed (default), found, or used. */
      outcome: 'passed' | 'found' | 'used'
    }
  | {
      kind: 'lift'
      baseline: EnvironmentRef
      variant: EnvironmentRef
      points: Delta
      interval: Interval
      baselineRate: Rate
      variantRate: Rate
      /** Every other variant, with its own interval; never dropped. */
      others: Array<{ variant: EnvironmentRef; points: Delta; interval: Interval; rate: Rate }>
    }
  | {
      kind: 'tied-ceiling'
      baseline: EnvironmentRef
      variant: EnvironmentRef
      rate: Rate
      assertions: number
      lead: { measure: MeasureKey; baseline: Figure; variant: Figure; delta: Delta }
    }
  | {
      kind: 'choice'
      question: string
      options: Array<{ label: string; count: number }>
      trials: number
      noPick: number
    }
  | {
      kind: 'measure'
      label: string
      unit: 'tokens' | 'ms' | 'usd' | 'count' | 'lines' | 'files'
      spread: Spread
    }
  | {
      kind: 'judge'
      label: string
      question: string
      scale: [number, number]
      threshold: number | null
      spread: Spread
      atOrAbove: Count | null
    }
  | {
      kind: 'text'
      question: string
      answered: Count
      lead: Quote | null
      /** When many answers collapse to one quote shown in the headline. */
      leadRole: 'sole' | 'representative' | null
    }
  | {
      kind: 'regression'
      worse: number
      fixed: number
      /** First gated worse/fixed change, else first change row. */
      lead: ChangeRow | null
    }
  | {
      /** A graded eval against its gates, as `reeval run` words it. */
      kind: 'gate'
      /** Pass/score summary (`80% (4/5)`, `infra error`, `skipped`). */
      result: string
      /** Gate status line (`gate: allPass() failed`, `report-only`, …). */
      gateStatus: string
      /** Evaluated gates on this eval, each carrying its `source`. */
      gates: ReportGate[]
      /** Whether failing a gate fails the run. */
      gated: boolean
      /** `pass` and `fail` only for a gated eval; `report` for one that only reports. */
      standing: 'pass' | 'fail' | 'report' | 'infra' | 'skipped'
    }

export type CheckCell = {
  status: 'pass' | 'fail' | 'mixed' | 'na' | 'error' | 'not-run'
  passed: number
  /** Pass plus fail; never counts `notApplicable`. */
  answered: number
  notApplicable: number
  preSatisfied: number
  /** `12 of 12`, `0 of 4`, `n/a`, `12 of 12, 12 pre-satisfied`. */
  text: string
  /** Why the check was n/a when known (`expect.skip` reason); null otherwise. */
  reason: string | null
}

export type AssertionRow = {
  label: string
  matcher: string
  at: string | null
  /** One entry per column key; every column present. */
  cells: Record<string, CheckCell>
  total: CheckCell
}

export type BreakdownRow = {
  /** One value per axis, repeated on every row. */
  keys: string[]
  rate: Rate | null
  measures: MeasureCells
}

export type TaskResults = {
  kind: 'task'
  columns: string[]
  assertions: AssertionRow[]
  axes: string[]
  breakdown: BreakdownRow[]
  /** The cross-group median row; null with one group. */
  median: BreakdownRow | null
}

export type CompareEnvironment = {
  id: string
  label: string
  environment: string
  environmentDigest: string | null
  role: 'baseline' | 'variant'
  change: string | null
  /** Distinct first-turn prompt hashes over the environment's trials. */
  prompts: string[]
}

export type MeasureVsBaseline = {
  value: Spread | null
  delta: Delta | null
  /** `3 of 4` harnesses lower than the baseline; null on the baseline. */
  lower: Count | null
}

export type EnvironmentRow = {
  environment: string
  rate: Rate
  lift: Delta | null
  interval: Interval | null
  /** Pass-rate certainty only; measure direction lives in measure cells. */
  verdict: 'baseline' | 'helped' | 'made-worse' | 'within-noise' | 'too-few-trials'
  /** Always `pass-rate` for this column today. */
  verdictScope: 'pass-rate'
  measures: Record<MeasureKey, MeasureVsBaseline>
}

export type EffortPivotRow = {
  /** A harness label, or `Median` for the cross-harness row. */
  harness: string
  environment: string
  rate: Rate
  measures: Record<MeasureKey, MeasureVsBaseline>
}

export type BehaviorRow = { label: string; matcher: string; cells: Record<string, Count | null> }

export type ContrastRow = {
  from: string
  to: string
  measure: 'pass-rate' | MeasureKey
  delta: Delta
  interval: Interval | null
  verdict: 'helped' | 'made-worse' | 'within-noise' | 'too-few-trials' | 'fewer' | 'more'
  /** `pass-rate` when the contrast is on pass rate; else the measure's own direction. */
  verdictScope: 'pass-rate' | 'measure'
}

export type VariantComparison = {
  kind: 'comparison'
  /** Baseline first, then variants in declaration order. */
  environments: CompareEnvironment[]
  /** Set when every environment passed every applicable assertion; `assertionsByEnvironment` is then empty. */
  uniformLead: string | null
  summary: EnvironmentRow[]
  assertionsByEnvironment: AssertionRow[]
  behavior: BehaviorRow[]
  /** From `contrastsOf`; empty with one variant. */
  contrasts: ContrastRow[]
  effortByHarness: EffortPivotRow[]
}

export type ChangeRow = {
  signal: string
  kind: 'outcome' | 'assertion' | 'judgment' | 'choice' | 'measure' | 'observation'
  harness: string | null
  prior: string
  current: string
  delta: Delta | null
  status: CompareStatus
  gate: boolean
}

export type RegressionChanges = {
  kind: 'regression'
  baseRunId: string
  /** Prior-run identity for reproducible comparison. */
  prior: {
    runId: string
    startedAt: string
    gitSha: string | null
    branch: string | null
    author: string
  }
  /** Experimental inputs that changed (`stackChanges` / config), not outcome rows. */
  whatChanged: string[]
  rows: ChangeRow[]
  unchanged: ChangeRow[]
}

export type ChoiceBreakdown = {
  question: string
  /** Sorted by count, then by first appearance. */
  options: Array<{ label: string; count: number }>
  noPick: number
  rows: Array<{
    environment: string | null
    prompt: string | null
    harness: string
    counts: Record<string, number>
    trials: number
    text: string
  }>
  passByPick: Array<{ option: string; rate: Rate }>
}

export type DiscoveryRate = {
  what: string
  matcher: string
  found: Count
  rows: Array<{ keys: string[]; found: Count }>
  /**
   * For a skill, the trials that found it by where the skill they checked came from, its first
   * use in the report's `facts`: one source a trial, so the counts sum to at most `found`. An
   * trial counts in none when it has no facts, when its passing `toHaveCalledSkill` had a label
   * of its own (which doesn't name the skill), when the check that found it was a `not.`, or when
   * the matcher passed on a call the facts leave out (a failed call, or a file under
   * `skills/<name>/` that isn't its `SKILL.md`). Empty without facts.
   */
  sources: Array<{ source: 'placed' | 'skill-dir' | 'elsewhere' | 'mcp' | 'web'; count: number }>
}

export type JudgeRow = {
  label: string
  question: string
  /** The `expect(verdict).toPass()` label that gates on it; null for a diagnostic judgment. */
  assertion: string | null
  threshold: number | null
  keys: string[]
  spread: Spread
  /** Null when `threshold` is null (diagnostic): omit from "At or above". */
  atOrAbove: Count | null
}

export type PairwiseRow = {
  question: string
  cut: CompareCut
  a: string
  b: string
  aWins: number
  bWins: number
  ties: number
  pairs: number
  reasons: Array<{ text: string; cites: [TrialRef, TrialRef]; input: string | null }>
}

export type JudgmentBreakdown = { axes: string[]; scores: JudgeRow[]; pairwise: PairwiseRow[] }

export type Quote = {
  text: string
  trial: TrialRef
  harness: string
  environment: string | null
  case: string | null
  input: string | null
}

export type QualitativeAnswers = {
  question: string
  answered: Count
  /** From the analysis; null without one. */
  themes: Array<{ title: string; quotes: Quote[] }> | null
  entries: Quote[]
}

export type CaptureShot = {
  name: string
  /** Null when not kept. */
  href: string | null
  meta: string | null
  trial: TrialRef
  status: number | null
  pageErrors: number | null
  consoleErrors: number | null
}

export type CaptureGallery = {
  rows: Array<{
    harness: string
    environment: string | null
    case: string | null
    shots: CaptureShot[]
  }>
}

export type FailureCluster = {
  kind: 'assertion' | 'turn-error' | 'infra-error' | 'capture-error' | 'error'
  label: string
  at: string | null
  /** Members of the eval's counted trials. */
  count: Count
  trials: TrialRef[]
}

export type FailureClusters = {
  clusters: FailureCluster[]
  remarks: Array<{
    kind: Remark['kind']
    severity: Remark['severity']
    text: string
    fix: Remark['fix']
  }>
}

export type ReportClaim = {
  role: 'finding' | 'caveat' | 'action'
  text: string
  confidence: Confidence
  cites: TrialRef[]
  action: { kind: ActionKind; target: string; change: string; verify: string | null } | null
}

export type ProvenanceState = {
  /** `stateRows` without its `Context` row. */
  rows: Array<{ field: string; value: string }>
  context: { count: number; files: Array<{ path: string; sha256: string }> }
  artifacts: ArtifactLevel
  /** `../<runId>.json`. */
  record: string
  warnings: string[]
}

/** What a trial's task threw, as the report shows it. */
export type ReportFailure = {
  reason: string
  /** Each key of an `EvalError`'s meta, its value as text: a string as it is, anything else as JSON. */
  meta: Array<{ key: string; value: string }>
  /** The class of an error that isn't an `EvalError`, such as `TypeError`. */
  name: string | null
  /** How many turns the trial had sent when the task threw. */
  turn: number
  stack: string | null
}

/** One grader's result on a trial. */
export type GradeRow = {
  grader: string
  kind: 'code' | 'judge' | 'builtin'
  /** In [0, 1]; null for a grade that records only. */
  score: number | null
  weight: number
  required: boolean
  /** The grade as JSON, clipped to 200 characters; null when the grader errored. */
  grade: string | null
  error: string | null
}

export type TrialIndexRow = {
  id: string
  /** `TrialRecord.key`. */
  key: string
  evalId: string
  /** Structured agent identity (`id`, `harness`, `model`). */
  agent: ReportAgent
  harness: string
  environment: string | null
  case: string | null
  outcome: Exclude<Outcome, 'skipped'> | 'canceled'
  reclassified: boolean
  turnError: string | null
  /** Deterministic one-line failure reason; empty string on pass. */
  whatHappened: string
  /** What its task threw (`TrialRecord.failure`); absent when it threw nothing. */
  failure?: ReportFailure
  tokens: Figure
  agentMs: Figure
  /** Wall-clock trial duration (`trial.durationMs`). */
  durationMs: Figure
  toolCalls: Figure
  /** Model calls (`activity.llmCalls`). */
  steps: Figure
  /** Total known USD cost (agent + judge) for this trial. */
  costUsd: Figure
  /**
   * What its trajectory shows it did, from the report's `facts`; absent when the report had none
   * for it, such as a passing trial whose trajectory `evidence` didn't keep.
   */
  facts?: TrialFacts
  /** `TrialRecord.score`; absent when it has none. */
  score?: number
  /** Each of the trial's grades, in the eval's order; absent when no grader ran. */
  grades?: GradeRow[]
  /** Trial final state: diff summary, recorded files, and named artifacts. */
  finalState: ReportFinalState
  /** The target every `TrialRef` to this trial uses. */
  href: string
}

export type BlockMarkdown = {
  runHeader(header: RunHeader, single: boolean): string
  integrity(issues: IntegrityIssue[]): string
  rollup(rollup: ExecutiveRollup): string
  roster(rows: RosterRow[]): string
  evalSection(section: EvalSection, single: boolean): string
  actions(claims: ReportClaim[]): string
  provenance(state: ProvenanceState): string
  trialIndex(rows: TrialIndexRow[], single: boolean): string
}
