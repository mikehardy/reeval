// `.reeval/history.db`: a gitignored SQLite projection of the run records, for `reeval query`. Nothing in
// it isn't in the configured history folder or `.reeval/runs`; it's rebuilt incrementally from them on
// every query and can be deleted at any time.
import { mkdir, readFile, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { DatabaseSync, SQLInputValue } from 'node:sqlite'
import { UsageError } from '../errors.ts'
import { gatesLabel } from '../gate.ts'
import { RUN_ID, relativeFile, sha256 } from '../ids.ts'
import { BUILD_ID, ownRequire } from '../root.ts'
import type { JSONValue } from '../types.ts'
import { classifyTrial, declaredContext, isRuntimeState } from '../view/classify.ts'
import { filesChanged } from '../view/effort.ts'
import { cellMeasures, familyMeasures, type Measure } from '../view/measures.ts'
import { trajectoryByLine } from '../view/model.ts'
import { caseEntries, caseName } from './cases.ts'
import { DERIVED, DERIVED_TABLES, deriveFacts, PART_COLUMNS } from './facts.ts'
import { readingStamp, readRecord, recordNames, scratchDir, warnUnreadable } from './files.ts'
import { rowsOf } from './rows.ts'
import type { ToolClass } from './tool-class.ts'
import type { CellRecord, RunRecord, TrialRecord } from './types.ts'

/** Bump when the tables or views change: a database from another version is rebuilt. */
const DB_VERSION = 30
/** This build of reeval, like the header cache: another reeval re-derives every row. */
const BUILD = BUILD_ID
const PART_KEYS = Object.keys(PART_COLUMNS) as Array<keyof typeof PART_COLUMNS>

export const historyDbPath = (root: string) => join(root, '.reeval', 'history.db')

/** The Node floor (package `engines`); `node:sqlite` is in Node from 22.13, and before 24 it warns. */
export const SQLITE_NODE = '22.16.0'

export function nodeAtLeast(version: string, min = SQLITE_NODE): boolean {
  const [a = 0, b = 0, c = 0] = version.replace(/^v/, '').split('.').map(Number)
  const [x = 0, y = 0, z = 0] = min.split('.').map(Number)
  return a !== x ? a > x : b !== y ? b > y : c >= z
}

function loadSqlite(): typeof import('node:sqlite') {
  if (!nodeAtLeast(process.versions.node)) {
    throw new UsageError(
      `reeval query needs Node ${SQLITE_NODE} or later for node:sqlite (this is Node ${process.versions.node}).`,
    )
  }
  const emit = process.emitWarning
  // Only this module's "SQLite is an experimental feature" notice; every other warning prints.
  process.emitWarning = ((warning: string | Error, ...rest: unknown[]) => {
    const text = typeof warning === 'string' ? warning : warning.message
    if (/SQLite/.test(text)) return
    return (emit as (...args: unknown[]) => void).call(process, warning, ...rest)
  }) as typeof process.emitWarning
  try {
    return ownRequire('node:sqlite')
  } finally {
    process.emitWarning = emit
  }
}

const TABLES = `
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
-- The record file each run was read from, and its size and mtime when it was.
CREATE TABLE files (run_id TEXT PRIMARY KEY, path TEXT NOT NULL, size INTEGER NOT NULL, mtime_ms REAL NOT NULL);
CREATE TABLE runs (
  run_id TEXT PRIMARY KEY, recorded INTEGER NOT NULL, status TEXT, started_at TEXT, ended_at TEXT,
  duration_ms INTEGER, author TEXT, git_sha TEXT, branch TEXT, dirty INTEGER, runner TEXT,
  ci_provider TEXT, ci_url TEXT, pr_number INTEGER, pr_base TEXT, reeval TEXT, judge_model TEXT,
  judge_version TEXT, suite TEXT, evals INTEGER, trials INTEGER, pass INTEGER, fail INTEGER,
  not_gated INTEGER, infra_error INTEGER, skipped INTEGER, oracle INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE evals (
  run_id TEXT NOT NULL, key TEXT NOT NULL, id TEXT, slug TEXT, file TEXT, groups TEXT, name TEXT,
  tags TEXT, fingerprint TEXT, outcome TEXT, pass_rate REAL, sources TEXT, cases INTEGER,
  declared TEXT, min_score REAL, gated INTEGER, gates TEXT,
  PRIMARY KEY (run_id, key)
);
-- Each case of an eval with cases per run. verdict 'family': the case's outcome is its own, and
-- the eval's pass rate over its cases gates the run.
CREATE TABLE cases (
  run_id TEXT NOT NULL, eval_key TEXT NOT NULL, case_key TEXT NOT NULL, case_index INTEGER,
  name TEXT, outcome TEXT, verdict TEXT, pass_rate REAL, fingerprint TEXT, excluded TEXT,
  PRIMARY KEY (run_id, eval_key, case_key)
);
-- Each cell of each case: its passes and counted trials.
CREATE TABLE case_rates (
  run_id TEXT NOT NULL, eval_key TEXT NOT NULL, cell_key TEXT NOT NULL, case_key TEXT NOT NULL,
  case_index INTEGER, pass INTEGER, counted INTEGER, pass_rate REAL, outcome TEXT,
  PRIMARY KEY (run_id, eval_key, cell_key, case_key)
);
-- Each check (assertion label) per cell of each case, over that case's counted trials.
CREATE TABLE case_checks (
  run_id TEXT NOT NULL, eval_key TEXT NOT NULL, cell_key TEXT NOT NULL, case_key TEXT NOT NULL,
  label TEXT NOT NULL, pass INTEGER, fail INTEGER, error INTEGER, not_run INTEGER,
  not_applicable INTEGER
);
-- Every eval-level question answer (freeform or blinded pairwise), one row per question per eval.
CREATE TABLE eval_answers_m (
  run_id TEXT NOT NULL, eval_key TEXT NOT NULL, mode TEXT NOT NULL, question TEXT NOT NULL,
  model TEXT, resolved_model TEXT, answer TEXT, cost_usd REAL, duration_ms INTEGER,
  input_tokens INTEGER, output_tokens INTEGER, tool_calls INTEGER, error TEXT, trace_path TEXT
);
-- Every c.observe(name, value) a trial made, its last value per name: the JSON as text, its
-- kind, and the value again as num when it's a number and as text when it's a string. A value
-- over 4 KiB is kind 'file', with no value and its JSON's file_path in the run's folder.
CREATE TABLE trial_values_m (
  run_id TEXT NOT NULL, eval_key TEXT NOT NULL, cell_key TEXT NOT NULL, trial_key TEXT NOT NULL,
  trial_id TEXT, outcome TEXT, name TEXT NOT NULL, value TEXT, kind TEXT, num REAL, text TEXT,
  turn INTEGER, file_path TEXT, case_key TEXT
);
-- Each key of the meta an EvalError the task threw carried, as trial_values_m holds a value:
-- the JSON as text, its kind, num for a number and text for a string.
CREATE TABLE failure_meta_m (
  run_id TEXT NOT NULL, eval_key TEXT NOT NULL, cell_key TEXT NOT NULL, trial_key TEXT NOT NULL,
  trial_id TEXT, outcome TEXT, key TEXT NOT NULL, value TEXT, kind TEXT, num REAL, text TEXT,
  turn INTEGER, case_key TEXT
);
-- Every reconciled pair from a blinded pairwise question (swapped A/B + B/A passes).
CREATE TABLE pairwise_results_m (
  run_id TEXT NOT NULL, eval_key TEXT NOT NULL, question TEXT NOT NULL, agent_id TEXT NOT NULL,
  baseline TEXT NOT NULL, variant TEXT NOT NULL, baseline_trial_id TEXT NOT NULL,
  variant_trial_id TEXT NOT NULL, verdict TEXT NOT NULL, reasoning TEXT, ab_pick TEXT, ba_pick TEXT
);
-- Per-(agent, baseline, variant) tally for each blinded pairwise question.
CREATE TABLE question_pairs_m (
  run_id TEXT NOT NULL, eval_key TEXT NOT NULL, question TEXT NOT NULL, agent_id TEXT NOT NULL,
  baseline TEXT NOT NULL, variant TEXT NOT NULL, wins INTEGER, losses INTEGER, ties INTEGER,
  inconsistent INTEGER, total INTEGER
);
-- Each variant against its baseline on every measure: one row per measure (pass, check, judge,
-- question, tools, agentMs, tokens) and label, per eval per run.
CREATE TABLE measure_effects_m (
  run_id TEXT NOT NULL, eval_key TEXT NOT NULL, pooled INTEGER, agent TEXT, variant TEXT,
  cell_key TEXT, baseline TEXT, measure TEXT, label TEXT, variant_value REAL,
  baseline_value REAL, estimate REAL, lo REAL, hi REAL, p REAL, verdict TEXT, leaning TEXT,
  text TEXT, needed INTEGER, unit TEXT
);
CREATE TABLE case_lift_m (
  run_id TEXT NOT NULL, eval_key TEXT NOT NULL, name TEXT, agent TEXT, variant TEXT,
  cell_key TEXT, baseline TEXT,
  pairs INTEGER, variant_pass_rate REAL, baseline_pass_rate REAL, discordant_vc INTEGER,
  discordant_cv INTEGER, points REAL, lo REAL, hi REAL, method TEXT, p REAL,
  within_noise INTEGER, verdict TEXT, min_lift REAL, outcome TEXT, tools_ratio REAL,
  tools_p REAL, effort_verdict TEXT, agent_s_ratio REAL, agent_s_p REAL, time_verdict TEXT,
  tokens_ratio REAL, tokens_p REAL, tokens_verdict TEXT
);
CREATE TABLE cells (
  run_id TEXT NOT NULL, eval_key TEXT NOT NULL, key TEXT NOT NULL, role TEXT, variant TEXT,
  agent_id TEXT, agent_harness TEXT, agent_model TEXT, reasoning_effort TEXT, environment TEXT,
  environment_digest TEXT, sandbox TEXT, fingerprint TEXT,
  ${Object.values(PART_COLUMNS)
    .map(([, col]) => `${col} TEXT`)
    .join(', ')},
  trials INTEGER, pass INTEGER, fail INTEGER, infra_error INTEGER, skipped INTEGER, pass_rate REAL,
  outcome TEXT, lift_vs TEXT, lift_points REAL, lift_lo REAL, lift_hi REAL, within_noise INTEGER,
  min_lift REAL, comparable TEXT, cases INTEGER, rate_lo REAL, rate_hi REAL, rate_method TEXT,
  pass_at_k TEXT, pass_hat_k REAL, steps REAL, passing_steps REAL, tool_calls REAL,
  passing_tool_calls REAL, duration_ms REAL, passing_duration_ms REAL, cost_usd REAL,
  cost_per_success REAL,
  PRIMARY KEY (run_id, eval_key, key)
);
CREATE TABLE trials (
  run_id TEXT NOT NULL, eval_key TEXT NOT NULL, cell_key TEXT NOT NULL, key TEXT NOT NULL,
  id TEXT, n INTEGER, seq INTEGER, started_at TEXT, outcome TEXT, error_kind TEXT,
  error_message TEXT, duration_ms INTEGER, image_id TEXT, turns INTEGER, tools INTEGER,
  file_edits INTEGER, setup_ms INTEGER, agent_ms INTEGER, checks_ms INTEGER, judge_ms INTEGER,
  last_text TEXT, input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER,
  cache_write_tokens INTEGER, reasoning_tokens INTEGER, served_model TEXT, oom_kills INTEGER,
  reasoning_effort TEXT, served_reasoning_effort TEXT, files_changed INTEGER, reasoning_ms INTEGER,
  case_key TEXT, model_ms INTEGER, tool_ms INTEGER, waiting_ms INTEGER, other_ms INTEGER,
  cost_usd REAL, cost_basis TEXT, resource_scope TEXT, machine_size TEXT, machine_vcpus REAL,
  machine_memory_bytes INTEGER, cpu_seconds REAL, avg_cores REAL, peak_cores REAL,
  peak_memory_bytes INTEGER, disk_read_bytes INTEGER, disk_write_bytes INTEGER, p95_cores REAL,
  cgroup_peak_memory_bytes INTEGER, cpu_periods INTEGER, throttled_periods INTEGER,
  throttled_seconds REAL, llm_calls INTEGER, reason TEXT, score REAL,
  PRIMARY KEY (run_id, key)
);
CREATE TABLE judgements (
  run_id TEXT NOT NULL, trial_key TEXT NOT NULL, key TEXT NOT NULL, question TEXT,
  verdict TEXT, score REAL, threshold REAL, model TEXT, resolved_model TEXT, input_path TEXT,
  cost_usd REAL, cost_basis TEXT,
  PRIMARY KEY (run_id, trial_key, key)
);
CREATE TABLE environments (
  run_id TEXT NOT NULL, name TEXT NOT NULL, digest TEXT NOT NULL, parent TEXT, overrides TEXT,
  PRIMARY KEY (run_id, name, digest)
);
CREATE TABLE env_skills (
  run_id TEXT NOT NULL, environment TEXT NOT NULL, digest TEXT NOT NULL, name TEXT NOT NULL,
  source TEXT, commit_sha TEXT, sha256 TEXT, placement TEXT,
  PRIMARY KEY (run_id, environment, digest, name)
);
CREATE TABLE artifacts (
  run_id TEXT NOT NULL, trial_key TEXT NOT NULL, kind TEXT NOT NULL, path TEXT NOT NULL,
  sha256 TEXT, bytes INTEGER
);
-- What the agent could see, by content hash; runtime = 1 for an agent CLI's own session state,
-- declared = 1 for a file the environment declared (its skills' files, rules and config).
CREATE TABLE trial_context (
  run_id TEXT NOT NULL, trial_key TEXT NOT NULL, path TEXT NOT NULL, sha256 TEXT, runtime INTEGER,
  declared INTEGER
);
-- Every tool call in each trial's trajectory: its line in trajectory.jsonl (from 1), target,
-- ok (null when the harness never reported its result), class (context, dependency, web,
-- verify or workspace: a heuristic, see tool-class.ts) and subagent (the id of the subagent that
-- made it, as in subagents; null for the agent's own).
CREATE TABLE tool_calls (
  run_id TEXT NOT NULL, trial_key TEXT NOT NULL, line INTEGER NOT NULL, turn INTEGER,
  tool TEXT, target TEXT, ok INTEGER, duration_ms INTEGER, class TEXT, subagent TEXT
);
-- Each subagent a trial spawned (n from 1 in spawn order, turn from 0 as in tool_calls): id is
-- its spawn call's toolCallId, parent the id of the subagent that spawned it. status is null when
-- unknown or the turn ended first. events is streamed (its own calls are in tool_calls) or none (only its spawn
-- call and result are); tool_calls and file_edits are null then. Its tokens are its own model
-- calls', its own subagents' left out; null when its harness doesn't report them apart.
CREATE TABLE subagents (
  run_id TEXT NOT NULL, trial_key TEXT NOT NULL, n INTEGER NOT NULL, id TEXT NOT NULL,
  turn INTEGER, parent TEXT, agent TEXT, model TEXT, status TEXT, duration_ms INTEGER,
  background INTEGER, events TEXT, tool_calls INTEGER, file_edits INTEGER, input_tokens INTEGER,
  output_tokens INTEGER, cache_read_tokens INTEGER, cache_write_tokens INTEGER,
  reasoning_tokens INTEGER
);
-- Each placed file a tool call named (directly or through a glob), by the call's line.
CREATE TABLE context_reads (
  run_id TEXT NOT NULL, trial_key TEXT NOT NULL, line INTEGER NOT NULL, path TEXT NOT NULL
);
-- Each skill a tool call used, by the call's line: a load by name (Claude Code's Skill, OpenCode's
-- and fx's skill, Goose's load_skill) or a target under skills/<name>. source: placed (by the
-- environment's skills or a plugin, by toHaveCalledSkill's rule), skill-dir (another skill in a
-- skill directory some agent reads: a setup step, the workspace or a package manager put it there)
-- or elsewhere (a skills/<name>/SKILL.md read anywhere else, such as a package cache).
CREATE TABLE skill_uses (
  run_id TEXT NOT NULL, trial_key TEXT NOT NULL, line INTEGER NOT NULL, skill TEXT NOT NULL,
  source TEXT NOT NULL
);
-- Each skill a trial had or used that its environment didn't place: in an agent's skill
-- directory when the context was taken (source skill-dir, with its SKILL.md's path), or only seen
-- in a tool call (that call's source, and a null path).
CREATE TABLE found_skills (
  run_id TEXT NOT NULL, trial_key TEXT NOT NULL, skill TEXT NOT NULL, source TEXT NOT NULL,
  path TEXT
);
-- Each stdio MCP server start in each trial's turns (turn from 1): ms from spawning it to its
-- answer to initialize, null when it never answered.
CREATE TABLE mcp_startup (
  run_id TEXT NOT NULL, trial_key TEXT NOT NULL, turn INTEGER NOT NULL, server TEXT NOT NULL, ms INTEGER
);
-- Every expect / expect.require matcher call each trial of an older reeval made, in call order (seq from 1).
CREATE TABLE assertions (
  run_id TEXT NOT NULL, trial_key TEXT NOT NULL, eval_key TEXT NOT NULL, cell_key TEXT NOT NULL,
  seq INTEGER NOT NULL, label TEXT NOT NULL, labelled INTEGER, matcher TEXT, status TEXT,
  soft INTEGER, message TEXT, duration_ms INTEGER
);
-- Each check (assertion label) per cell over its counted trials; on a variant, its baseline's too.
CREATE TABLE cell_checks (
  run_id TEXT NOT NULL, eval_key TEXT NOT NULL, cell_key TEXT NOT NULL, label TEXT NOT NULL,
  pass INTEGER, fail INTEGER, error INTEGER, not_run INTEGER, not_applicable INTEGER,
  baseline_pass INTEGER, baseline_fail INTEGER, baseline_error INTEGER, baseline_not_run INTEGER,
  baseline_not_applicable INTEGER, verdict TEXT
);
${DERIVED_TABLES}
CREATE INDEX assertions_by_trial ON assertions (run_id, trial_key);
CREATE INDEX cells_by_eval ON cells (eval_key, key);
CREATE INDEX tool_calls_by_trial ON tool_calls (run_id, trial_key);
CREATE INDEX context_by_trial ON trial_context (run_id, trial_key);
CREATE INDEX context_reads_by_trial ON context_reads (run_id, trial_key);
CREATE INDEX skill_uses_by_trial ON skill_uses (run_id, trial_key);
CREATE INDEX found_skills_by_trial ON found_skills (run_id, trial_key);
CREATE INDEX trials_by_cell ON trials (run_id, eval_key, cell_key);
`

/** Canned questions about the history, as views to filter. */
const VIEWS = `
-- Variant against baseline, per agent, per run; points is the difference in pass rate.
CREATE VIEW lift AS
  SELECT c.run_id, r.started_at, r.branch, c.eval_key, c.agent_id AS agent, c.agent_model AS model, c.variant,
    c.lift_vs AS baseline, c.pass AS variant_pass, c.pass + c.fail AS variant_counted,
    k.pass AS baseline_pass, k.pass + k.fail AS baseline_counted, c.pass_rate AS variant_pass_rate,
    k.pass_rate AS baseline_pass_rate, c.lift_points AS points,
    c.lift_lo AS lo, c.lift_hi AS hi, c.within_noise, c.min_lift, c.outcome, c.fingerprint
  FROM cells c JOIN runs r USING (run_id)
  JOIN cells k ON k.run_id = c.run_id AND k.eval_key = c.eval_key AND k.key = c.lift_vs
  WHERE c.role = 'variant' AND COALESCE(r.oracle, 0) = 0;

-- Each variant against its baseline over an eval's cases, paired by case, per run.
CREATE VIEW case_lift AS
  SELECT f.*, r.started_at, r.branch
  FROM case_lift_m f JOIN runs r USING (run_id)
  WHERE COALESCE(r.oracle, 0) = 0;

-- Each variant against its baseline on every measure, one row per measure, per eval (pooled = 1:
-- over its cases, on an eval with several) per run: verdict better or worse when the measure's own test holds,
-- same at no difference, leans at a difference it doesn't hold; needed the runs (unit) to hold it.
CREATE VIEW measure_effects AS
  SELECT m.*, r.started_at, r.branch
  FROM measure_effects_m m JOIN runs r USING (run_id)
  WHERE COALESCE(r.oracle, 0) = 0;

-- Cells with mixed outcomes, pooled over runs whose fingerprints match once agent runtime state is
-- left out; 'flaky' needs FLAKY_MIN_TRIALS counted trials, else 'mixed'.
CREATE VIEW flaky_cells AS SELECT * FROM flaky_m;

-- Each run where a cell's fingerprint differs from its previous run: which parts, which context
-- paths, and noise = 1 when only agent runtime state changed (not a real change).
CREATE VIEW drift AS SELECT * FROM drift_m;

-- Each check per cell, comparable fingerprint and branch over recorded runs: how many newest runs
-- in a row it passed with no fail or error (on a variant, passed on both sides), their tries, and
-- the run that ended the streak (null: it never failed).
CREATE VIEW check_streaks AS SELECT * FROM check_streaks_m;

-- Tool calls, agent time and where it went (model, tool, waiting, other), and tokens per cell, and
-- a variant's against its baseline in the same run.
CREATE VIEW effort AS SELECT * FROM effort_m;

-- Each pair of environments (cells a and b) on one harness and sandbox, when an eval has two variants or
-- more: pass@1 lift of a over b, effort with its verdicts and separation, and the checks that
-- tell them apart. A variant against its baseline is here too; gating stays variant vs baseline.
CREATE VIEW contrasts AS SELECT * FROM contrasts_m;

-- Every eval-level question answer (freeform or blinded pairwise), with its run timestamp and branch.
CREATE VIEW eval_answers AS
  SELECT q.*, r.started_at, r.branch
  FROM eval_answers_m q JOIN runs r USING (run_id)
  WHERE COALESCE(r.oracle, 0) = 0;

-- Each value a trial observed with c.observe, with the trial's outcome and cell: tally text
-- with GROUP BY name, text, summarize num, or read an array's items with json_each(value).
CREATE VIEW trial_values AS
  SELECT v.*, c.agent_id AS agent, c.environment, c.role, c.variant, r.started_at, r.branch
  FROM trial_values_m v JOIN runs r USING (run_id)
  JOIN cells c ON c.run_id = v.run_id AND c.eval_key = v.eval_key AND c.key = v.cell_key
  WHERE COALESCE(r.oracle, 0) = 0;

-- Each key of the meta a trial's EvalError carried, with the trial's outcome and cell, its
-- reason beside it, and the turn the task threw after.
CREATE VIEW failure_meta AS
  SELECT m.*, a.reason, c.agent_id AS agent, c.environment, c.role, c.variant, r.started_at, r.branch
  FROM failure_meta_m m JOIN runs r USING (run_id)
  JOIN trials a ON a.run_id = m.run_id AND a.key = m.trial_key
  JOIN cells c ON c.run_id = m.run_id AND c.eval_key = m.eval_key AND c.key = m.cell_key
  WHERE COALESCE(r.oracle, 0) = 0;

-- Every reconciled pair from a blinded pairwise question (swapped A/B + B/A passes).
CREATE VIEW pairwise_results AS
  SELECT p.*, r.started_at, r.branch
  FROM pairwise_results_m p JOIN runs r USING (run_id)
  WHERE COALESCE(r.oracle, 0) = 0;

-- Per-(agent, baseline, variant) tally for each blinded pairwise question.
CREATE VIEW question_pairs AS SELECT * FROM question_pairs_m;

-- What a factor (environment, harness, model) did, by evidence tier: controlled (one run),
-- pooled (comparable runs, across evals over them, and across one run's evals, with its run_id),
-- observed (over time), not_measured (one level).
CREATE VIEW factor_effects AS SELECT * FROM factor_effects_m;

-- Whether each trial read each skill it had, and at which trajectory line: the tool calls
-- skill_uses has for it. A cell's skills are the ones its environment placed (source placed, with
-- their placement) and the ones any of its trials found (skill-dir or elsewhere, as found_skills
-- has them), so a found skill a trial never opened reads 0. A trial whose record has tool
-- calls but whose trajectory wasn't kept (or couldn't be read) is left out: unknown, not unread.
CREATE VIEW skill_reads AS
  WITH skills AS (
    SELECT c.run_id, c.eval_key, c.key AS cell_key, s.name AS skill, s.placement,
      'placed' AS source
    FROM cells c JOIN env_skills s ON s.run_id = c.run_id AND s.environment = c.environment
      AND s.digest = c.environment_digest
    UNION ALL
    SELECT a.run_id, a.eval_key, a.cell_key, f.skill, NULL AS placement,
      CASE WHEN MAX(f.source = 'skill-dir') THEN 'skill-dir' ELSE 'elsewhere' END AS source
    FROM found_skills f JOIN trials a ON a.run_id = f.run_id AND a.key = f.trial_key
    GROUP BY a.run_id, a.eval_key, a.cell_key, f.skill
  )
  SELECT a.run_id, a.eval_key, a.cell_key, a.key AS trial_key, a.id AS trial_id, c.variant,
    s.skill, s.placement, s.source,
    (SELECT MIN(u.line) FROM skill_uses u WHERE u.run_id = a.run_id AND u.trial_key = a.key
      AND u.skill = s.skill) AS read_line,
    (SELECT COUNT(*) FROM skill_uses u WHERE u.run_id = a.run_id AND u.trial_key = a.key
      AND u.skill = s.skill) AS reads
  FROM trials a
  JOIN runs r ON r.run_id = a.run_id
  JOIN cells c ON c.run_id = a.run_id AND c.eval_key = a.eval_key AND c.key = a.cell_key
  JOIN skills s ON s.run_id = a.run_id AND s.eval_key = a.eval_key AND s.cell_key = a.cell_key
  WHERE COALESCE(r.oracle, 0) = 0 AND (a.tools = 0
    OR EXISTS (SELECT 1 FROM tool_calls t WHERE t.run_id = a.run_id AND t.trial_key = a.key));

-- Tool calls per trial by class: context (a skill, placed or found, a rules file or other
-- placed file, an MCP tool of the environment), dependency (node_modules, site-packages, vendor,
-- --help), web, verify (a command the eval's checks run, or test/build/lint/tsc) and workspace.
-- A heuristic: shell commands are split into words and exclusions are not counted.
CREATE VIEW context_use AS
  SELECT a.run_id, a.eval_key, a.cell_key, c.environment, a.key AS trial_key, a.id AS trial_id,
    t.class, COUNT(*) AS calls, MIN(t.line) AS first_line,
    (SELECT x.target FROM tool_calls x WHERE x.run_id = a.run_id AND x.trial_key = a.key
      AND x.class = t.class ORDER BY x.line LIMIT 1) AS example
  FROM tool_calls t
  JOIN trials a ON a.run_id = t.run_id AND a.key = t.trial_key
  JOIN runs r ON r.run_id = a.run_id
  JOIN cells c ON c.run_id = a.run_id AND c.eval_key = a.eval_key AND c.key = a.cell_key
  WHERE COALESCE(r.oracle, 0) = 0
  GROUP BY a.run_id, a.key, t.class;

-- Each file the environment declared (its skills' files, rules), per trial: how many tool calls
-- named it, directly or through a glob, and the first one's trajectory line (null: never read).
-- Left out, like skill_reads, for a trial whose tool calls weren't read from a trajectory.
CREATE VIEW skill_files AS
  SELECT a.run_id, a.eval_key, a.cell_key, c.environment, a.key AS trial_key,
    a.id AS trial_id, x.path,
    (SELECT COUNT(*) FROM context_reads r WHERE r.run_id = a.run_id AND r.trial_key = a.key
      AND r.path = x.path) AS reads,
    (SELECT MIN(r.line) FROM context_reads r WHERE r.run_id = a.run_id AND r.trial_key = a.key
      AND r.path = x.path) AS first_line
  FROM trial_context x
  JOIN trials a ON a.run_id = x.run_id AND a.key = x.trial_key
  JOIN runs run ON run.run_id = a.run_id
  JOIN cells c ON c.run_id = a.run_id AND c.eval_key = a.eval_key AND c.key = a.cell_key
  WHERE COALESCE(run.oracle, 0) = 0 AND x.declared = 1 AND (a.tools = 0
    OR EXISTS (SELECT 1 FROM tool_calls t WHERE t.run_id = a.run_id AND t.trial_key = a.key));

-- Failed trials and infra errors (an OOM kill among them) with the cell's harness, model, each
-- of its environment's skills, the reason the task threw (an EvalError's, or another error's
-- message) and the label of the first check that failed.
CREATE VIEW failing_trials AS
  SELECT a.run_id, r.started_at, a.eval_key, a.key AS trial_key, a.cell_key, c.agent_id AS agent,
    c.agent_model AS model, c.environment, s.name AS skill, a.outcome, a.score, a.error_kind, a.error_message,
    a.reason, a.duration_ms, a.oom_kills,
    (SELECT x.label FROM assertions x WHERE x.run_id = a.run_id AND x.trial_key = a.key
      AND x.status = 'fail' ORDER BY x.seq LIMIT 1) AS first_failed_check
  FROM trials a JOIN runs r USING (run_id)
  JOIN cells c ON c.run_id = a.run_id AND c.eval_key = a.eval_key AND c.key = a.cell_key
  LEFT JOIN env_skills s ON s.run_id = c.run_id AND s.environment = c.environment
    AND s.digest = c.environment_digest
  WHERE a.outcome IN ('fail', 'infra_error') AND COALESCE(r.oracle, 0) = 0;

-- Each trial's machine (its sandbox's provider and size, and the vCPUs and memory it gave) and
-- what the trial used there: CPU seconds, average, 95th percentile and peak cores, peak memory,
-- a container's cgroup memory.peak and CPU throttling, and a VM's disk bytes; cpu_share and
-- memory_share are average cores and peak memory over what it gave, throttled_share the share of
-- a container's quota periods the quota held it back in. scope
-- container counts the container's own processes, machine the whole VM. The fake sandbox's
-- trials are left out; one whose sandbox had nothing to read (cgroup v1, a macOS VM) has its
-- machine and null usage.
CREATE VIEW trial_resources AS
  SELECT a.run_id, r.started_at, a.eval_key, a.cell_key, a.key AS trial_key, c.agent_id AS agent,
    c.agent_model AS model, c.environment, c.sandbox, a.resource_scope AS scope, a.machine_size,
    a.machine_vcpus, a.machine_memory_bytes, a.outcome, a.duration_ms, a.cpu_seconds,
    a.avg_cores, a.p95_cores, a.peak_cores, a.peak_memory_bytes, a.cgroup_peak_memory_bytes,
    a.cpu_periods, a.throttled_periods, a.throttled_seconds, a.disk_read_bytes,
    a.disk_write_bytes, a.avg_cores / a.machine_vcpus AS cpu_share,
    CAST(a.peak_memory_bytes AS REAL) / a.machine_memory_bytes AS memory_share,
    CAST(a.throttled_periods AS REAL) / NULLIF(a.cpu_periods, 0) AS throttled_share
  FROM trials a JOIN runs r USING (run_id)
  JOIN cells c ON c.run_id = a.run_id AND c.eval_key = a.eval_key AND c.key = a.cell_key
  WHERE a.resource_scope IS NOT NULL AND COALESCE(r.oracle, 0) = 0;

-- Each check of a variant cell beside its baseline's: whether it tells them apart.
CREATE VIEW check_discrimination AS
  SELECT k.run_id, k.eval_key, c.agent_id AS agent, c.variant, c.key AS cell_key, k.label,
    k.pass AS variant_pass, k.fail AS variant_fail, k.not_run AS variant_not_run,
    k.baseline_pass, k.baseline_fail, k.baseline_not_run, k.verdict
  FROM cell_checks k
  JOIN runs r ON r.run_id = k.run_id
  JOIN cells c ON c.run_id = k.run_id AND c.eval_key = k.eval_key AND c.key = k.cell_key
  WHERE c.role = 'variant' AND k.verdict IS NOT NULL AND COALESCE(r.oracle, 0) = 0;

-- Each check (an older reeval's expect label) per cell per run, on every cell (baseline and variant alike), over the
-- cell's counted trials. rate = pass / (pass + fail): an error (the matcher couldn't answer) and
-- a not-run (an expect.require or a thrown error before it ended the body) are left out; null when neither passed nor failed.
CREATE VIEW check_rates AS
  SELECT k.run_id, k.eval_key, k.cell_key, c.agent_id AS agent, c.environment, c.role, k.label, k.pass,
    k.fail, k.error, k.not_run, CAST(k.pass AS REAL) / NULLIF(k.pass + k.fail, 0) AS rate
  FROM cell_checks k
  JOIN runs r ON r.run_id = k.run_id
  JOIN cells c ON c.run_id = k.run_id AND c.eval_key = k.eval_key AND c.key = k.cell_key
  WHERE COALESCE(r.oracle, 0) = 0;

-- One eval per run: outcome, gates, pass rate, with the branch and pull request.
-- An eval with cases is one row; its cases are in cases.
CREATE VIEW eval_trend AS
  SELECT e.eval_key, r.run_id, r.started_at, r.branch, r.pr_number, r.recorded, e.outcome,
    e.cases, e.pass_rate, e.fingerprint, e.min_score, e.gated, e.gates
  FROM (SELECT key AS eval_key, * FROM evals) e JOIN runs r USING (run_id)
  WHERE COALESCE(r.oracle, 0) = 0;

-- Each judge question's pass rate per cell per run, where it differs from that cell's last run.
CREATE VIEW verdict_flips AS
  WITH rates AS (
    SELECT j.run_id, a.eval_key, a.cell_key, j.key AS judgment_key, j.question,
      AVG(j.verdict = 'pass') AS pass_rate, COUNT(*) AS n
    FROM judgements j JOIN trials a ON a.run_id = j.run_id AND a.key = j.trial_key
    JOIN runs r ON r.run_id = j.run_id
    WHERE COALESCE(r.oracle, 0) = 0
    GROUP BY j.run_id, a.eval_key, a.cell_key, j.key
  ), ordered AS (
    SELECT *, LAG(pass_rate) OVER w AS prev_pass_rate, LAG(run_id) OVER w AS prev_run_id
    FROM rates WINDOW w AS (PARTITION BY eval_key, cell_key, judgment_key ORDER BY run_id)
  )
  SELECT run_id, prev_run_id, eval_key, cell_key, judgment_key, question, prev_pass_rate,
    pass_rate, n
  FROM ordered WHERE prev_run_id IS NOT NULL AND pass_rate IS NOT prev_pass_rate;
`

export const VIEW_NAMES = [
  'lift',
  'case_lift',
  'effort',
  'contrasts',
  'question_pairs',
  'pairwise_results',
  'eval_answers',
  'trial_values',
  'failure_meta',
  'factor_effects',
  'measure_effects',
  'skill_reads',
  'context_use',
  'skill_files',
  'flaky_cells',
  'drift',
  'failing_trials',
  'trial_resources',
  'eval_trend',
  'verdict_flips',
  'check_discrimination',
  'check_rates',
  'check_streaks',
]

const json = (value: unknown) => JSON.stringify(value)

/** An observed value's JSON kind, as `trial_values.kind` names it. */
const valueKind = (value: JSONValue) =>
  value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value

/** `trials.last_text` is the agent's final message, capped: most "why" questions start there. */
export const LAST_TEXT_LIMIT = 2048

/**
 * What a cell's results can be pooled on across runs: its fingerprint parts, with the context
 * part replaced by the context files that aren't an agent CLI's own runtime state, and without
 * the gate, which scores the trials but doesn't change them.
 */
export function comparableFingerprint(cell: CellRecord, trials: TrialRecord[]): string {
  const { context: _context, gate: _gate, ...parts } = cell.fingerprintParts
  const files = new Map<string, string>()
  for (const a of trials) {
    if (a.cell !== cell.key) continue
    for (const c of a.context) if (!isRuntimeState(c.path)) files.set(c.path, c.sha256)
  }
  return sha256(json({ parts, context: [...files].sort(([a], [b]) => (a < b ? -1 : 1)) }))
}

function insertRun(
  db: DatabaseSync,
  record: RunRecord,
  recorded: boolean,
  trajectories: Map<string, string>,
): void {
  const run = (sql: string, ...values: Array<SQLInputValue | undefined>) =>
    db.prepare(sql).run(...values.map((v) => v ?? null))
  const { runner, summary, git } = record
  run(
    `INSERT INTO runs VALUES (${Array(27).fill('?').join(', ')})`,
    record.runId,
    recorded ? 1 : 0,
    record.status,
    record.startedAt,
    record.endedAt,
    record.durationMs,
    record.author,
    git?.sha ?? null,
    git?.branch ?? null,
    git ? (git.dirty ? 1 : 0) : null,
    runner.kind,
    runner.kind === 'ci' ? runner.provider : null,
    runner.kind === 'ci' ? runner.runUrl : null,
    runner.kind === 'ci' ? (runner.pr?.number ?? null) : null,
    runner.kind === 'ci' ? (runner.pr?.baseRef ?? null) : null,
    record.stack.reeval,
    record.stack.judge.model,
    record.stack.judge.version,
    record.suite ?? null,
    summary.evals,
    summary.trials,
    summary.pass,
    summary.fail,
    summary.notGated,
    summary.infraError,
    summary.skipped,
    record.oracle ? 1 : 0,
  )
  for (const env of record.environments) {
    run(
      'INSERT OR IGNORE INTO environments VALUES (?, ?, ?, ?, ?)',
      record.runId,
      env.name,
      env.digest,
      env.parent,
      json(env.overrides),
    )
    for (const s of env.skills) {
      run(
        'INSERT OR IGNORE INTO env_skills VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        record.runId,
        env.name,
        env.digest,
        s.name,
        s.source,
        s.commit,
        s.sha256,
        s.placement,
      )
    }
  }
  const envOf = new Map(record.environments.map((env) => [env.digest, env]))
  for (const e of record.evals) {
    const cellEnv = new Map(e.cells.map((c) => [c.key, c.environmentDigest ?? '']))
    run(
      `INSERT INTO evals VALUES (${Array(17).fill('?').join(', ')})`,
      record.runId,
      e.key,
      e.id,
      e.slug,
      e.file,
      json(e.group),
      e.name,
      json(e.tags),
      e.fingerprint,
      e.outcome,
      e.passRate,
      json(e.sources),
      e.caseCount ?? null,
      e.todo ? 'todo' : e.skip ? 'skip' : null,
      e.minScore ?? null,
      e.gated ? 1 : 0,
      e.gates?.length ? gatesLabel(e.gates) : null,
    )
    if ((e.caseCount ?? 0) < 2)
      for (const c of e.cells)
        if (c.role === 'variant' && c.lift)
          insertMeasures(
            run,
            record.runId,
            e.key,
            false,
            c,
            c.lift.vs,
            cellMeasures(e, c.key, c.lift.vs),
          )
    for (const k of e.cases ?? []) {
      run(
        `INSERT INTO cases VALUES (${Array(10).fill('?').join(', ')})`,
        record.runId,
        e.key,
        k.key,
        k.index,
        caseName(e, k),
        k.outcome,
        k.verdict ?? null,
        k.passRate,
        k.fingerprint,
        k.excluded ? json(k.excluded) : null,
      )
      for (const c of k.cells) {
        run(
          `INSERT INTO case_rates VALUES (${Array(9).fill('?').join(', ')})`,
          record.runId,
          e.key,
          c.key,
          k.key,
          k.index,
          c.pass,
          c.pass + c.fail,
          c.passRate,
          c.outcome,
        )
        for (const check of c.checks ?? []) {
          run(
            `INSERT INTO case_checks VALUES (${Array(10).fill('?').join(', ')})`,
            record.runId,
            e.key,
            c.key,
            k.key,
            check.label,
            check.pass,
            check.fail,
            check.error,
            check.notRun,
            check.notApplicable,
          )
        }
      }
    }
    for (const c of e.cells) {
      const p = c.fingerprintParts
      const m = c.metrics
      run(
        `INSERT INTO cells VALUES (${Array(41 + PART_KEYS.length)
          .fill('?')
          .join(', ')})`,
        record.runId,
        e.key,
        c.key,
        c.role,
        c.variant ?? null,
        c.agent.id,
        c.agent.harness,
        c.agent.model,
        c.effort ?? null,
        c.environment,
        c.environmentDigest,
        c.sandbox,
        c.fingerprint,
        ...PART_KEYS.map((k) => p[k] ?? null),
        c.trials,
        c.pass,
        c.fail,
        c.infraError,
        c.skipped,
        c.passRate,
        c.outcome,
        c.lift?.vs ?? null,
        c.lift?.points ?? null,
        c.lift?.interval.lo ?? null,
        c.lift?.interval.hi ?? null,
        c.lift ? (c.lift.withinNoise ? 1 : 0) : null,
        c.lift?.minLift ?? null,
        comparableFingerprint(c, e.trials),
        c.rate?.cases ?? null,
        c.rate?.interval.lo ?? null,
        c.rate?.interval.hi ?? null,
        c.rate?.interval.method ?? null,
        json(m.passAtK),
        m.passHatK,
        m.steps,
        m.passingSteps,
        m.toolCalls,
        m.passingToolCalls,
        m.durationMs,
        m.passingDurationMs,
        m.costUsd,
        m.costPerSuccess,
      )
      for (const k of c.checks ?? []) {
        run(
          `INSERT INTO cell_checks VALUES (${Array(15).fill('?').join(', ')})`,
          record.runId,
          e.key,
          c.key,
          k.label,
          k.pass,
          k.fail,
          k.error,
          k.notRun,
          k.notApplicable,
          k.baseline?.pass ?? null,
          k.baseline?.fail ?? null,
          k.baseline?.error ?? null,
          k.baseline?.notRun ?? null,
          k.baseline?.notApplicable ?? null,
          k.verdict ?? null,
        )
      }
    }
    for (const answer of e.answers ?? []) {
      run(
        `INSERT INTO eval_answers_m VALUES (${Array(14).fill('?').join(', ')})`,
        record.runId,
        e.key,
        answer.mode,
        answer.question,
        answer.model,
        answer.resolvedModel ?? null,
        answer.mode === 'freeform' ? answer.answer : null,
        answer.costUsd,
        answer.durationMs,
        answer.tokens.input,
        answer.tokens.output,
        answer.toolCalls,
        answer.error ?? null,
        answer.trace?.path ?? null,
      )
      if (answer.mode !== 'pairwise') continue
      for (const p of answer.pairs) {
        run(
          `INSERT INTO pairwise_results_m VALUES (${Array(12).fill('?').join(', ')})`,
          record.runId,
          e.key,
          answer.question,
          p.agentId,
          p.baseline,
          p.variant,
          p.baselineTrialId,
          p.variantTrialId,
          p.verdict,
          p.reasoning,
          p.orders.ab.pick,
          p.orders.ba.pick,
        )
      }
      for (const s of answer.summary) {
        run(
          `INSERT INTO question_pairs_m VALUES (${Array(11).fill('?').join(', ')})`,
          record.runId,
          e.key,
          answer.question,
          s.agentId,
          s.baseline,
          s.variant,
          s.wins,
          s.losses,
          s.ties,
          s.inconsistent,
          s.total,
        )
      }
    }
    for (const a of e.trials) {
      run(
        `INSERT INTO trials VALUES (${Array(57).fill('?').join(', ')})`,
        record.runId,
        e.key,
        a.cell,
        a.key,
        a.id,
        a.n,
        a.seq,
        a.startedAt,
        a.outcome,
        a.error?.kind ?? null,
        a.error?.message ?? null,
        a.durationMs,
        a.imageId,
        a.turns.length,
        a.activity.tools,
        a.activity.fileEdits,
        a.timings.setupMs,
        a.timings.agentMs,
        a.timings.checksMs,
        a.timings.judgeMs,
        a.turns.at(-1)?.text.slice(0, LAST_TEXT_LIMIT) ?? null,
        a.usage?.input ?? null,
        a.usage?.output ?? null,
        a.usage?.cacheRead ?? null,
        a.usage?.cacheWrite ?? null,
        a.usage?.reasoning ?? null,
        a.turns.findLast((t) => t.model)?.model ?? null,
        a.error?.resource?.cause === 'oom' ? a.error.resource.kills : 0,
        a.effort ?? null,
        a.servedEffort ?? null,
        filesChanged(a.finalState.changedFiles),
        a.activity.reasoningMs ?? null,
        a.case ?? null,
        a.timeSplit?.modelMs ?? null,
        a.timeSplit?.toolMs ?? null,
        a.timeSplit?.waitingMs ?? null,
        a.timeSplit?.otherMs ?? null,
        a.cost?.usd ?? null,
        a.cost?.basis ?? null,
        a.resources?.scope ?? null,
        a.resources?.machine.size ?? null,
        a.resources?.machine.vcpus ?? null,
        a.resources?.machine.memoryBytes ?? null,
        a.resources?.usage?.cpuSeconds ?? null,
        a.resources?.usage?.avgCores ?? null,
        a.resources?.usage?.peakCores ?? null,
        a.resources?.usage?.peakMemoryBytes ?? null,
        a.resources?.usage?.diskReadBytes ?? null,
        a.resources?.usage?.diskWriteBytes ?? null,
        a.resources?.usage?.p95Cores ?? null,
        a.resources?.usage?.cgroupPeakMemoryBytes ?? null,
        a.resources?.usage?.throttling?.periods ?? null,
        a.resources?.usage?.throttling?.throttledPeriods ?? null,
        a.resources?.usage?.throttling?.throttledSeconds ?? null,
        a.activity.llmCalls ?? null,
        a.failure?.reason ?? null,
        a.score ?? null,
      )
      const env = envOf.get(cellEnv.get(a.cell) ?? '')
      const skills = env?.skills.map((x) => x.name) ?? []
      for (const c of a.context) {
        run(
          'INSERT INTO trial_context VALUES (?, ?, ?, ?, ?, ?)',
          record.runId,
          a.key,
          c.path,
          c.sha256,
          isRuntimeState(c.path) ? 1 : 0,
          declaredContext(c.path, skills) ? 1 : 0,
        )
      }
      for (const [i, t] of a.turns.entries()) {
        for (const m of t.mcpStartup ?? []) {
          run(
            'INSERT INTO mcp_startup VALUES (?, ?, ?, ?, ?)',
            record.runId,
            a.key,
            i + 1,
            m.server,
            m.ms,
          )
        }
      }
      for (const [i, x] of (a.assertions ?? []).entries()) {
        run(
          `INSERT INTO assertions VALUES (${Array(12).fill('?').join(', ')})`,
          record.runId,
          a.key,
          e.key,
          a.cell,
          i + 1,
          x.label,
          x.labelled ? 1 : 0,
          x.matcher,
          x.status,
          x.soft ? 1 : 0,
          x.message ?? null,
          x.durationMs ?? null,
        )
      }
      for (const x of a.subagents ?? []) {
        run(
          `INSERT INTO subagents VALUES (${Array(19).fill('?').join(', ')})`,
          record.runId,
          a.key,
          x.n,
          x.id,
          x.turn,
          x.parent ?? null,
          x.agent ?? null,
          x.model ?? null,
          x.status,
          x.durationMs,
          x.background ? 1 : 0,
          x.events,
          x.toolCalls,
          x.fileEdits,
          x.usage?.input ?? null,
          x.usage?.output ?? null,
          x.usage?.cacheRead ?? null,
          x.usage?.cacheWrite ?? null,
          x.usage?.reasoning ?? null,
        )
      }
      const trajectory = trajectories.get(a.key)
      const classified = classifyTrial(
        a,
        { skills, mcp: env?.mcp ?? [] },
        trajectory === undefined ? undefined : trajectoryByLine(trajectory),
      )
      for (const t of classified.calls) {
        run(
          'INSERT INTO tool_calls VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
          record.runId,
          a.key,
          t.line,
          t.turn,
          t.tool,
          t.target,
          t.ok === null ? null : t.ok ? 1 : 0,
          t.durationMs,
          t.class,
          t.subagent,
        )
        for (const path of t.files) {
          run('INSERT INTO context_reads VALUES (?, ?, ?, ?)', record.runId, a.key, t.line, path)
        }
        for (const { skill, source } of t.skills) {
          run(
            'INSERT INTO skill_uses VALUES (?, ?, ?, ?, ?)',
            record.runId,
            a.key,
            t.line,
            skill,
            source,
          )
        }
      }
      for (const [skill, f] of classified.found) {
        run(
          'INSERT INTO found_skills VALUES (?, ?, ?, ?, ?)',
          record.runId,
          a.key,
          skill,
          f.source,
          f.path,
        )
      }
      for (const o of a.observations ?? []) {
        run(
          `INSERT INTO trial_values_m VALUES (${Array(14).fill('?').join(', ')})`,
          record.runId,
          e.key,
          a.cell,
          a.key,
          a.id,
          a.outcome,
          o.name,
          o.file ? null : JSON.stringify(o.value),
          o.file ? 'file' : valueKind(o.value),
          typeof o.value === 'number' ? o.value : null,
          typeof o.value === 'string' ? o.value : null,
          o.turn,
          o.file?.path ?? null,
          a.case ?? null,
        )
      }
      for (const [key, value] of Object.entries(a.failure?.meta ?? {})) {
        run(
          `INSERT INTO failure_meta_m VALUES (${Array(13).fill('?').join(', ')})`,
          record.runId,
          e.key,
          a.cell,
          a.key,
          a.id,
          a.outcome,
          key,
          JSON.stringify(value),
          valueKind(value),
          typeof value === 'number' ? value : null,
          typeof value === 'string' ? value : null,
          a.failure?.turn ?? null,
          a.case ?? null,
        )
      }
      for (const j of a.judgements) {
        run(
          'INSERT OR IGNORE INTO judgements VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
          record.runId,
          a.key,
          j.key,
          j.question,
          j.verdict,
          j.score,
          j.threshold,
          j.model,
          j.resolvedModel ?? null,
          a.finalState.files.judgeInput?.path ?? null,
          j.cost?.usd ?? null,
          j.cost?.basis ?? null,
        )
      }
      for (const [kind, ref] of Object.entries(a.finalState.files)) {
        if (ref == null || typeof ref.path !== 'string') continue
        run(
          'INSERT INTO artifacts VALUES (?, ?, ?, ?, ?, ?)',
          record.runId,
          a.key,
          kind,
          ref.path,
          ref.sha256,
          ref.bytes,
        )
      }
      a.checks.forEach((c, i) => {
        if (!c.log) return
        run(
          'INSERT INTO artifacts VALUES (?, ?, ?, ?, ?, ?)',
          record.runId,
          a.key,
          `check:${i + 1}`,
          c.log.path,
          c.log.sha256,
          c.log.bytes,
        )
      })
    }
    const members = e.lifts?.length ? caseEntries(e) : []
    for (const l of e.lifts ?? [])
      insertMeasures(
        run,
        record.runId,
        e.key,
        true,
        e.cells.find((c) => c.key === l.variant),
        l.vs,
        familyMeasures(members, l),
      )
    for (const l of e.lifts ?? []) {
      const effort = l.effort
      const cell = e.cells.find((c) => c.key === l.variant)
      run(
        `INSERT INTO case_lift_m VALUES (${Array(30).fill('?').join(', ')})`,
        record.runId,
        e.key,
        e.name,
        cell?.agent.id ?? null,
        cell?.variant ?? cell?.environment ?? null,
        l.variant,
        l.vs,
        l.pairs,
        l.variantRate,
        l.baselineRate,
        l.discordant?.variantOnly ?? null,
        l.discordant?.baselineOnly ?? null,
        l.points,
        l.interval.lo,
        l.interval.hi,
        l.interval.method,
        l.p,
        l.withinNoise ? 1 : 0,
        l.verdict,
        l.minLift ?? null,
        l.outcome,
        effort?.tools.ratio ?? null,
        effort?.tools.p ?? null,
        effort?.tools.verdict ?? null,
        effort?.agentMs.ratio ?? null,
        effort?.agentMs.p ?? null,
        effort?.agentMs.verdict ?? null,
        effort?.tokens?.ratio ?? null,
        effort?.tokens?.p ?? null,
        effort?.tokens?.verdict ?? null,
      )
    }
  }
}

function insertMeasures(
  run: (sql: string, ...values: Array<SQLInputValue | undefined>) => unknown,
  runId: string,
  evalKey: string,
  pooled: boolean,
  cell: CellRecord | undefined,
  baseline: string,
  measures: readonly Measure[] | null,
): void {
  for (const m of measures ?? [])
    run(
      `INSERT INTO measure_effects_m VALUES (${Array(20).fill('?').join(', ')})`,
      runId,
      evalKey,
      pooled ? 1 : 0,
      cell?.agent.id ?? null,
      cell?.variant ?? cell?.environment ?? null,
      cell?.key ?? null,
      baseline,
      m.measure,
      m.label,
      m.variant,
      m.baseline,
      m.estimate,
      m.lo,
      m.hi,
      m.p,
      m.verdict,
      m.leaning,
      m.text,
      m.needed,
      m.unit,
    )
}

const DATA_TABLES = [
  'measure_effects_m',
  'runs',
  'evals',
  'cases',
  'case_rates',
  'case_lift_m',
  'eval_answers_m',
  'trial_values_m',
  'failure_meta_m',
  'pairwise_results_m',
  'question_pairs_m',
  'cells',
  'trials',
  'judgements',
  'environments',
  'env_skills',
  'artifacts',
  'trial_context',
  'tool_calls',
  'subagents',
  'context_reads',
  'skill_uses',
  'found_skills',
  'mcp_startup',
  'assertions',
  'cell_checks',
  'case_checks',
]

function removeRun(db: DatabaseSync, runId: string): void {
  for (const table of DATA_TABLES) db.prepare(`DELETE FROM ${table} WHERE run_id = ?`).run(runId)
  db.prepare('DELETE FROM files WHERE run_id = ?').run(runId)
}

function freshSchema(db: DatabaseSync): void {
  const objects = rowsOf<{ type: string; name: string }>(
    db.prepare("SELECT type, name FROM sqlite_schema WHERE type IN ('table', 'view')"),
  )
  for (const o of objects) {
    if (o.name.startsWith('sqlite_')) continue
    db.exec(`DROP ${o.type === 'view' ? 'VIEW' : 'TABLE'} IF EXISTS "${o.name}"`)
  }
  db.exec(TABLES)
  db.exec(VIEWS)
  db.prepare('INSERT INTO meta VALUES (?, ?), (?, ?)').run(
    'version',
    String(DB_VERSION),
    'build',
    String(BUILD),
  )
}

function current(db: DatabaseSync): boolean {
  try {
    const rows = rowsOf<{
      key: string
      value: string
    }>(db.prepare('SELECT key, value FROM meta'))
    const meta = Object.fromEntries(rows.map((r) => [r.key, r.value]))
    return meta.version === String(DB_VERSION) && meta.build === String(BUILD)
  } catch {
    return false
  }
}

/** Each trial's trajectory.jsonl, by trial key, where the run kept it. */
async function readTrajectories(dir: string, record: RunRecord): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  for (const e of record.evals) {
    for (const a of e.trials) {
      const ref = a.finalState.files.trajectory
      if (!ref) continue
      const text = await readFile(join(dir, record.runId, ...ref.path.split('/')), 'utf8').catch(
        () => null,
      )
      if (text !== null) out.set(a.key, text)
    }
  }
  return out
}

export type SyncResult = { runs: number; added: number; removed: number; rebuilt: boolean }

/**
 * Brings the projection up to date with the record files: recorded runs in `historyDir` win over
 * the same run's scratch copy in `.reeval/runs`. Only new, changed or removed files are touched.
 */
async function sync(
  db: DatabaseSync,
  root: string,
  historyDir: string,
  rebuild: boolean,
): Promise<SyncResult> {
  const wanted = new Map<string, { path: string; recorded: boolean }>()
  for (const [dir, recorded] of [
    [historyDir, true],
    [scratchDir(root), false],
  ] as const) {
    for (const name of (await recordNames(dir)) ?? []) {
      const runId = name.slice(0, -5)
      if (!RUN_ID.test(runId) || wanted.has(runId)) continue
      wanted.set(runId, { path: join(dir, name), recorded })
    }
  }
  let rebuilt = false
  let added = 0
  let removed = 0
  // IMMEDIATE takes the write lock before the first read, so a second process syncing the same
  // database waits for this one and then sees its rows, instead of inserting the same runs.
  db.exec('BEGIN IMMEDIATE')
  try {
    if (rebuild) db.exec('DROP TABLE IF EXISTS meta')
    rebuilt = !current(db)
    if (rebuilt) freshSchema(db)
    const known = new Map(
      rowsOf<{
        run_id: string
        path: string
        size: number
        mtime_ms: number
      }>(db.prepare('SELECT run_id, path, size, mtime_ms FROM files')).map((r) => [r.run_id, r]),
    )
    for (const runId of known.keys()) {
      if (!wanted.has(runId)) {
        removeRun(db, runId)
        removed++
      }
    }
    for (const [runId, { path, recorded }] of wanted) {
      const info = await stat(path)
      const stamp = readingStamp(path)
      // A regrade changes what the run reads as without touching its record file.
      const rel = stamp ? `${relativeFile(root, path)}#${sha256(stamp)}` : relativeFile(root, path)
      const had = known.get(runId)
      if (had && had.path === rel && had.size === info.size && had.mtime_ms === info.mtimeMs) {
        continue
      }
      let record: RunRecord
      try {
        record = await readRecord(path)
      } catch (error) {
        warnUnreadable(path, error)
        continue
      }
      if (had) removeRun(db, runId)
      insertRun(db, record, recorded, await readTrajectories(dirname(path), record))
      db.prepare('INSERT INTO files VALUES (?, ?, ?, ?)').run(runId, rel, info.size, info.mtimeMs)
      added++
    }
    if (added || removed || rebuilt) deriveFacts(db)
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
  return { runs: wanted.size, added, removed, rebuilt }
}

export type QueryResult = { columns: string[]; rows: Array<Record<string, unknown>> }

export type HistoryDb = {
  sync: SyncResult
  /** Runs one read-only statement, with `params` bound to its `?`s, or by name (`:run`). */
  query(sql: string, params?: SQLInputValue[] | Record<string, SQLInputValue>): QueryResult
  /** Every table and view, with its columns. */
  schema(): Array<{ name: string; type: 'table' | 'view'; columns: string[] }>
  close(): void
}

/** Opens `.reeval/history.db`, synced with the records; statements after this are read-only. */
export async function openHistoryDb(
  root: string,
  historyDir: string,
  options: { rebuild?: boolean } = {},
): Promise<HistoryDb> {
  const { DatabaseSync } = loadSqlite()
  const path = historyDbPath(root)
  await mkdir(dirname(path), { recursive: true })
  const writer = new DatabaseSync(path)
  let synced: SyncResult
  try {
    // Long enough for another process's first build of a large history; that process is working,
    // not stuck, and this one finds its rows once it has the lock.
    writer.exec('PRAGMA busy_timeout = 120000')
    synced = await sync(writer, root, historyDir, options.rebuild ?? false)
  } finally {
    writer.close()
  }
  // Queries get their own read-only connection, so no statement (not even a PRAGMA) can write.
  const db = new DatabaseSync(path, { readOnly: true })
  db.exec('PRAGMA busy_timeout = 5000')
  return {
    sync: synced,
    query(sql, params = []) {
      try {
        const statement = db.prepare(sql)
        const rows = (
          Array.isArray(params) ? statement.all(...params) : statement.all(params)
        ) as Array<Record<string, unknown>>
        // `columns()` is newer than the Node floor; without it, a query with no rows has none.
        const columns =
          typeof statement.columns === 'function'
            ? statement.columns().map((c) => c.name)
            : Object.keys(rows[0] ?? {})
        return { columns, rows }
      } catch (error) {
        const message = (error as Error).message
        throw new UsageError(
          /readonly|read-only/i.test(message)
            ? `reeval query is read-only: .reeval/history.db is a projection of the run records (${message})`
            : `reeval query: ${message}`,
        )
      }
    },
    schema() {
      const objects = rowsOf<{ name: string; type: 'table' | 'view' }>(
        db.prepare(
          `SELECT name, type FROM sqlite_schema WHERE type IN ('table', 'view') AND name NOT IN ('meta', 'files', 'case_lift_m', 'measure_effects_m', ${DERIVED.map((d) => `'${d}'`).join(', ')}) AND name NOT LIKE 'sqlite_%' ORDER BY type, name`,
        ),
      )
      return objects.map((o) => ({
        ...o,
        columns: rowsOf<{ name: string }>(db.prepare(`PRAGMA table_info("${o.name}")`)).map(
          (c) => c.name,
        ),
      }))
    },
    close: () => db.close(),
  }
}
