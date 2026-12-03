# compare, cells, lift and questions

## Contents

- What `compare` runs
- Gates and lift
- Effort and contrasts
- Labeled checks that discriminate
- `questions`

## What `compare` runs

`compare` answers "does this environment help?". `compare: { baseline, variants }` names
both sides: the baseline is what each variant is measured against, and `baseline` is required.

Each variant runs as that environment on its own, with the same prompt and checks. `compare`
does not layer, inherit or extend. Share setup first (the example is in SKILL.md).

- Trials = evals × harnesses × (1 baseline + variants) × trials per cell. The example is 1 eval, 2 cells
  (`<harness>/plain/<sandbox>` baseline, `<harness>/house-style/<sandbox>` variant), 8 trials.
- With `trials` unset at every level, a compare with variants runs 4 a cell, the fewest trials a
  side a lift verdict needs (the plan notes `trials 4 (compare default)`); anything else runs once,
  including a compare with two or more `cases`: its lift pairs cases, so add cases rather than
  trials (the plan notes `trials 1 a case`).
  Any level that sets `trials`, `trials: 1` and `--trials` included, replaces it, and a suite's
  `maxTrials` caps it. A compare with `cases` runs each case once: its lift pools over the cases.
  Don't set `trials: 1` in the config unless you mean every compare to run once.
- `parent.extend(name, spec)` appends the child's spec as a new layer. The child wins
  on shared keys; `setup` concatenates. Call it before `compare`. Two stacks that should not
  share are two `defineEnvironment` calls, then `{ baseline, variants }`.
- `environment` beside `compare` (on the same object) is exit 2: move it to `compare.baseline`.
  An inherited `environment` is not applied as files, skills or variables. A side that omits
  `sandbox` uses the cascaded `sandbox` option, else implicit Docker; `.extend()` keeps the
  parent env's sandbox when the child omits it.
- There is no `strategy` field. A suite's `compare: false` strips variants and runs
  the baseline, which then gates like an eval without compare. `compare: false` on `defineEval` is an error.

## Gates and lift

- Only variant cells gate, by the eval's `gate`. A baseline's misses
  show in its environment's count (`plain  0 of 4`) and never fail the run. `compare.agents: [cursor({ model: 'composer-2.5' })]` compares on some harnesses only.
- With `trials > 1` and `gate: allPass()`, a cell passes only if every counted trial passes
  (pass^k); `anyPass()` passes when at least one does (pass@k), `passRate(r)` when the pass rate
  reaches `r`, and unset `gate` only reports. Infra errors don't count; a cell is `infra_error`
  only when nothing counted.
- **Lift** is the variant's mean score minus the baseline's, with a 95% interval. The result block
  prints it as an effect word after the variant's count: `helped`, `made it worse`, or `can't
  tell yet` below four trials a side or when the interval crosses 0; `-v` adds the difference
  and interval. `reeval query factor_effects` and `reeval explain` use the same four: below
  it the lift is `insufficient` (not measured), never a results line. When the eval's sources changed across the compared runs, that
  difference is `not comparable: the eval changed`, not an effect, and mixed counts such as
  `6/10 vs 8/9` are not a results line.
- `gate: minLift(0)` (or `minLift(0.2)`) fails a variant whose lift interval's lower bound is
  below the minimum (`low > 0` for `minLift(0)`).

## Effort and contrasts

- From four trials a side the result block adds an **effort** table: each environment's median tool
  calls, agent time and, when both sides reported usage, tokens, which often shows a skill's
  effect before pass@1 does:
  `effort  tools  time  tokens` / `plain  54  1m 39s  2,890k` / `with-house-greeting  3  6.6s  57k`.
  A cell without usage is left out of the token sample only; if either side then
  has none, the token metric is omitted, not `insufficient`. Effort's rank test needs
  `trials: 4` a cell, as lift does (below it lift shows only a direction and effort can't be tested; the plan hints so, at `trials: 1` too); `reeval query effort` has
  its p-values, verdicts and whether the ranges are `separated`.
- **One comparison per variant** against its baseline covers every measure: pass rate, each
  check's pass rate, each judge's scores, each compare question's votes, tool calls, agent time
  and tokens. Each is `better`, `worse`, `same` or `leans` (a difference its own test doesn't hold
  yet, at p below 0.1 and of at least 10 points, 0.05 of a judge's score, 60/40 of 4 or more
  decisive pairs for a question at p below 0.2, or 10% of an effort median, with the runs that would hold it;
  weaker is `same`, unless the sample is too small for its test to show anything: "12× faster,
  but 3 trials a side can't confirm it; 4 is the least that can"). A question counts votes, both
  orders of each pair, as its standings do ("in 8 of 8 votes (4 of 4 decisive pairs)"). Each measure keeps its own 0.05, so with identical environments some measure reads
  better or worse by chance in about 1 run in 14 at 4 a side, and 1 in 7 at 8 or more. The status list prints the ones that hold under the
  variant (`Same pass rate · 5× faster.`), `reeval diff -v` the leans too, and
  `reeval query measure_effects` has a row per measure. When both environments pass every run, a measure
  that holds is the result (no remark), one that leans raises `too-few-trials` with the runs, and
  all the same raises `cant-tell-apart`.
- With two variants or more, `reeval query contrasts` sets every pair of environments side by side,
  variant against variant too.
- `reeval query skill_files` says which declared files (`SKILL.md`, references, rules) each
  trial opened, and `context_use` counts its tool calls as `context`, `dependency`
  (`node_modules`, `--help`), `web`, `verify` or `workspace`: a heuristic, read it as counts.

## Graders that discriminate

- **Name each requirement** with a grader's `name` option:
  `hasFile('greet.js', /export/, { name: 'exports greet' })`. In a compare, keep independent
  requirements as separate graders, not one `required` grader in front of the rest, so each
  says which environment met it.
  Changing a name changes the eval's fingerprint. Name judges too
  (`judge(q, { name: 'social-oauth', inputs: { diff: true } })`).

## `questions`

```ts
export default defineEval({
  compare: { baseline: plain, variants: [houseStyle] },
  questions: [
    // freeform: synthesizes across all trials of the eval after they finish
    'Why did trials fail, and what patterns appear across variants?',
    // pairwise: blinded, order-swapped comparison over matched baseline/variant pairs
    {
      question: 'Which greet.js reads more like our house style?',
      pairwise: true,
    },
  ],
  task: async (c) => { /* … */ },
})
```

- `questions` sits beside `compare`, on an eval (never the config or a suite), and works without a
  `compare` too. Each entry is a non-empty string or `{ question, pairwise?: true, model? }`.
  Eval-level questions use tools to inspect diffs, transcripts, text files and graders on
  demand, so there are no `across`, `choices` or input keys (`diff`, `trajectory`, etc.). For
  visual checks of `c.capture()` screenshots, use `judge(..., { inputs: { artifacts: ... } })`.
- **Freeform (default):** synthesizes across every finished trial of the eval after the trials
  complete. Answers land in `reeval query eval_answers`.
- **`pairwise: true` (compare evals only):** pairs each baseline trial with its matching variant
  trial (`pass` and `fail` alike, skipping `infra_error` and `skipped`), blinds candidate names to
  `Candidate A` and `Candidate B`, and queries the model in both orders (`A/B` and `B/A`). Read
  per-pair verdicts in `reeval query pairwise_results` and win/loss/tie/inconsistent summaries in
  `reeval query question_pairs`.
- Questions annotate and never gate: pass, fail and the exit code stay the graders'. Their model
  is the entry's `model`, else `explain.model`, else the run's judge when it's a language model
  (not `typesafe-ai/*`); with none, `reeval run` exits 2 at plan time while `--dry-run` still lists
  them. Test with `fakeExplain({ vote: 'A' | 'B' | 'tie' | (pair) => … | { error } })` and
  `fakeExplain({ answer: 'text' | { answer, citations? } | (q) => … | { error } })` from
  `reeval/judge`.
