# Run 20261204T152819Z_d11e4f0_reeval-corpus_5b8d

2 of 2 counted trials passed, 1 infra errors. 9s wall time. No USD cost recorded. d11e4f0.

Run `20261204T152819Z_d11e4f0_reeval-corpus_5b8d` by reeval-corpus, 2026-12-04, reeval 0.32.0, varying trials per cell.

> [!WARNING]
> Integrity: read these before the results.
>
> - 4 counted trials reported no token usage; token medians omit them. [A1](./cases-ada-756e9f/fake-plain-docker-98d88a/1/trajectory.jsonl), [A5](./cases-ada-756e9f/fake-with-house-greeting-docker-a9116f/1/trajectory.jsonl), [A7](./cases-grace-113891/fake-plain-docker-98d88a/1/trajectory.jsonl), [A8](./cases-grace-113891/fake-with-house-greeting-docker-a9116f/1/trajectory.jsonl)
> - 1 counted trial reported no token usage; token medians omit them. [A2](./fails-a-grader-and-a-judge-2e648e/fake-fake-fake-dc13e2/1/trajectory.jsonl)
> - 8 counted trials reported no token usage; token medians omit them. [A3](./skill-9c53c0/fake-plain-docker-98d88a/1/diff.patch), [A10](./skill-9c53c0/fake-plain-docker-98d88a/2/diff.patch), [A12](./skill-9c53c0/fake-plain-docker-98d88a/3/diff.patch), [A14](./skill-9c53c0/fake-plain-docker-98d88a/4/diff.patch), [A6](./skill-9c53c0/fake-with-house-greeting-docker-a9116f/1/diff.patch), [A11](./skill-9c53c0/fake-with-house-greeting-docker-a9116f/2/diff.patch), [A13](./skill-9c53c0/fake-with-house-greeting-docker-a9116f/3/diff.patch), [A15](./skill-9c53c0/fake-with-house-greeting-docker-a9116f/4/diff.patch)
> - 1 counted trial reported no token usage; token medians omit them. [A9](./writes-greet-js-b165c7/fake-fake-fake-dc13e2/1/diff.patch)

## Summary

The house-style skill lifts the pass rate.

| Evaluation | Shape / environments | Primary result | Effort |
| --- | --- | --- | --- |
| [cases](#cases) | ab; 2 prompts, 1 coding harness, 2 environments, 4 trials | with-house-greeting vs plain: +100 pts pass rate (100% vs 0%) | not reported |
| [fails-a-grader-and-a-judge](#fails-a-grader-and-a-judge) | task; 1 coding harness, 1 trial | 0% (0/1) (report-only) | not reported |
| [greets-in-welsh](#greets-in-welsh) | task; 1 coding harness, 0 trials | skipped | not reported |
| [is-skipped-for-now](#is-skipped-for-now) | task; 1 coding harness, 0 trials | skipped | not reported |
| [never-starts](#never-starts) | task; 1 coding harness, 1 trial | infra error | not reported |
| [skill](#skill) | ab; 1 coding harness, 2 environments, 8 trials | with-house-greeting vs plain: ±0 pts pass rate (100% vs 100%) | not reported |
| [writes-greet-js](#writes-greet-js) | task; 1 coding harness, 1 trial | 100% (1/1) (report-only) | not reported |

### Key findings across evaluations

- Every eval ran once.
- The variant passed where the baseline failed.

## Coding harnesses

| Coding harness | Model | Effort | Served models | Gateway | Trials |
| --- | --- | --- | --- | --- | --- |
| broken | n/a | n/a | n/a | n/a | 1 |
| fake | n/a | n/a | fake-1[fast=true] | n/a | 14 |

## cases

`evals/cases.eval.ts`. A/B. 2 prompts, 1 coding harness, 2 environments, 4 trials.

with-house-greeting against the plain baseline

**with-house-greeting vs plain: +100 pts pass rate (100% vs 0%)**

n = 2 vs 2 counted trials. 95% CI +7 pts to +100 pts. 2 per side is below 4, so this cannot come back helped or made worse.

### Key findings

- Every eval ran once.
- The variant passed where the baseline failed.
- The broken harness never started.

### Cell metrics

Gates: allPass() passed; minLift(0.2) failed.

| Variant | Pass rate | pass^2 | pass@2 | Steps | Tools | Time | Cost / pass |
| --- | --- | --- | --- | --- | --- | --- | --- |
| plain | 0% (0/2) | 0% | 0% | n/a | (1) | (4s) | n/a |
| with-house-greeting | 100% (2/2) | 100% | 100% | n/a | 1 | 4s | n/a |

### Baseline vs. variants

- **plain** (`sha256:eca09e8f139fb2456ce711a4f177ce81d9a5fdef6f8cdc80e9746ba8c5a9aae9`): baseline
- **with-house-greeting** (`sha256:7b5dd0e29b0dce7a2b796abca66e941ba97b932c7ddbf22e4efc09f381b2a5f7`): variant: with-house-greeting

| Environment | Pass rate | Lift | Pass-rate verdict | Tokens | Tool calls | Turns | Cost | Agent time | Files changed | Lines added | Lines removed |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| plain | 0% | n/a | Baseline | not reported | 1 | 1 | not reported | 0.3s | 2 | 2 | 0 |
| with-house-greeting | 100% | +100 pts | Too few trials | not reported | 1 (±0%) | 1 (±0%) | not reported | 0.2s (-49%) | 1 (-50%) | 1 (-50%) | 0 |

### Effort by coding harness

| Coding harness | Environment | Pass rate | Tokens | Tool calls | Turns | Cost | Agent time | Files changed | Lines added | Lines removed |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| fake | plain | 0% | not reported | 1 | 1 | not reported | 0.3s | 2 | 2 | 0 |
| fake | with-house-greeting | 100% | not reported | 1 (±0%) | 1 (±0%) | not reported | 0.2s (-49%) | 1 (-50%) | 1 (-50%) | 0 |

### Failures and caveats

| Kind | Label | At | Count | Trials |
| --- | --- | --- | --- | --- |
| error | score 0.00 below 1: succeeded:grep -q Ahoy greet.js scored 0.00 | n/a | 2 of 4 | [A1](./cases-ada-756e9f/fake-plain-docker-98d88a/1/trajectory.jsonl), [A7](./cases-grace-113891/fake-plain-docker-98d88a/1/trajectory.jsonl) |

#### Worth knowing

- (concern) The with-house-greeting variant, paired over 2 cases: better, but a paired lift needs 6 cases that differ between the environments to hold. It runs 2× faster, but 2 cases can't confirm it; 5 is the least that can. Fix at evals/cases.eval.ts: add cases, so 6 or more can differ between the environments.

## fails-a-grader-and-a-judge

`evals/fails-a-grader-and-a-judge.eval.ts`. Task. 1 coding harness, 1 trial.

**0% (0/1)** (report-only)

Report only: ungated, never fails the run. 1 counted trial, 1 coding harness.

### Key findings

- Every eval ran once.
- The variant passed where the baseline failed.
- The broken harness never started.

### Cell metrics

Gates: report-only.

| Agent | Pass rate | Steps | Tools | Time | Cost / pass |
| --- | --- | --- | --- | --- | --- |
| fake | 0% (0/1) | n/a | (1) | (921ms) | n/a |

### Failures and caveats

| Kind | Label | At | Count | Trials |
| --- | --- | --- | --- | --- |
| error | score 0.50 below 1: succeeded:grep -q Bonjour greet.js scored 0.00 | n/a | 1 of 1 | [A2](./fails-a-grader-and-a-judge-2e648e/fake-fake-fake-dc13e2/1/trajectory.jsonl) |

## greets-in-welsh

`evals/greets-in-welsh.eval.ts`. Task. 1 coding harness, 0 trials.

**skipped**

Not run.

### Key findings

- Every eval ran once.
- The variant passed where the baseline failed.
- The broken harness never started.

### Cell metrics

Gates: report-only.

| Agent | Pass rate | Steps | Tools | Time | Cost / pass |
| --- | --- | --- | --- | --- | --- |
| fake | n/a | n/a | n/a | n/a | n/a |

## is-skipped-for-now

`evals/is-skipped-for-now.eval.ts`. Task. 1 coding harness, 0 trials.

**skipped**

Not run.

### Key findings

- Every eval ran once.
- The variant passed where the baseline failed.
- The broken harness never started.

### Cell metrics

Gates: report-only.

| Agent | Pass rate | Steps | Tools | Time | Cost / pass |
| --- | --- | --- | --- | --- | --- |
| fake | n/a | n/a | n/a | n/a | n/a |

## never-starts

`evals/never-starts.eval.ts`. Task. 1 coding harness, 1 trial.

**infra error**

No trial counted: each ended in an infra error.

### Key findings

- Every eval ran once.
- The variant passed where the baseline failed.
- The broken harness never started.

### Cell metrics

Gates: report-only.

| Agent | Pass rate | Steps | Tools | Time | Cost / pass |
| --- | --- | --- | --- | --- | --- |
| broken | n/a | n/a | n/a | n/a | n/a |

### Failures and caveats

| Kind | Label | At | Count | Trials |
| --- | --- | --- | --- | --- |
| infra-error | the fake sandbox fell over | n/a | 1 of 1 | [A4](#trial-never-starts-broken-fake-fake-1-f473d78e) |

## skill

`evals/skill.eval.ts`. A/B. 1 coding harness, 2 environments, 8 trials.

with-house-greeting against the plain baseline

**with-house-greeting vs plain: ±0 pts pass rate (100% vs 100%)**

n = 4 vs 4 counted trials. 95% CI -49 pts to +49 pts. The interval spans 0: within noise.

### Key findings

- Every eval ran once.
- The variant passed where the baseline failed.
- The broken harness never started.

### Cell metrics

Gates: report-only.

| Variant | Pass rate | pass^4 | pass@3 | Steps | Tools | Time | Cost / pass |
| --- | --- | --- | --- | --- | --- | --- | --- |
| plain | 100% (4/4) | 100% | 100% | n/a | 1 | 4s | n/a |
| with-house-greeting | 100% (4/4) | 100% | 100% | n/a | 1 | 3s | n/a |

### Baseline vs. variants

- **plain** (`sha256:eca09e8f139fb2456ce711a4f177ce81d9a5fdef6f8cdc80e9746ba8c5a9aae9`): baseline
- **with-house-greeting** (`sha256:7b5dd0e29b0dce7a2b796abca66e941ba97b932c7ddbf22e4efc09f381b2a5f7`): variant: with-house-greeting

| Environment | Pass rate | Lift | Pass-rate verdict | Tokens | Tool calls | Turns | Cost | Agent time | Files changed | Lines added | Lines removed |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| plain | 100% | n/a | Baseline | not reported | 1 | 1 | not reported | 0.3s | 2 | 2 | 0 |
| with-house-greeting | 100% | ±0 pts | Within noise | not reported | 1 (±0%) | 1 (±0%) | not reported | 0.1s (-50%) | 1 (-50%) | 1 (-50%) | 0 |

### Effort by coding harness

| Coding harness | Environment | Pass rate | Tokens | Tool calls | Turns | Cost | Agent time | Files changed | Lines added | Lines removed |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| fake | plain | 100% | not reported | 1 | 1 | not reported | 0.3s | 2 | 2 | 0 |
| fake | with-house-greeting | 100% | not reported | 1 (±0%) | 1 (±0%) | not reported | 0.1s (-50%) | 1 (-50%) | 1 (-50%) | 0 |

### Pairwise review

| Question | Cut | A | B | A wins | B wins | Ties | Pairs |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Which greeting reads more like our house style? | within | with-house-greeting | plain | 4 | 0 | 0 | 4 |

### Answers (report-only): How did the agent pick its greeting?

1 of 1 answered.

- It followed the prompt and used the house style when the skill was present. ([A3, fake](./skill-9c53c0/fake-plain-docker-98d88a/1/diff.patch))

### Failures and caveats

#### Worth knowing

- (concern) The with-house-greeting variant and the baseline passed every trial (4 of 4 and 4 of 4), but the variant looks different: "Which greeting reads more like our house style?" picked the variant in 8 of 8 votes (4 of 4 decisive pairs); about 6 trials a side would confirm it. Fix at evals/skill.eval.ts: set trials: 6, where the soonest of these would hold.

## writes-greet-js

`evals/writes-greet-js.eval.ts`. Task. 1 coding harness, 1 trial.

**100% (1/1)** (report-only)

Report only: ungated, never fails the run. 1 counted trial, 1 coding harness.

### Key findings

- Every eval ran once.
- The variant passed where the baseline failed.
- The broken harness never started.

### Cell metrics

Gates: report-only.

| Agent | Pass rate | Steps | Tools | Time | Cost / pass |
| --- | --- | --- | --- | --- | --- |
| fake | 100% (1/1) | n/a | 1 | 735ms | n/a |

## Recommended actions

- Rerun the compare

## State

| Field | Value |
| --- | --- |
| Executed at | d11e4f031ac9 on main, clean (the commit that adds this record is later) |
| Lockfiles | none found |
| Images | reeval-sandbox:cursor-0.1.10 · id 707db4333399 · no registry digest (built locally) · CLI @cursor/sdk 1.5.3 |
| Agents | broken, fake (served fake-1[fast=true]) |
| Resources | docker 2 vCPU 4.0 GiB: 12 trials · CPU 0.4 s (avg 0.04, peak 0.06 cores) · memory peak 13 MiB |
| Environments | fake eca09e8f139f; plain eca09e8f139f; with-house-greeting 7b5dd0e29b0d · skills house-greeting |
| Judge | fake · threshold 0.8 · version de6bc901d780 |
| Packages | jiti 2.7.0 · @reeval/harness-antigravity 0.1.18 · @reeval/harness-opencode 0.2.17 · @reeval/harness-goose 0.1.18 · @reeval/harness-pi 0.2.11 · @reeval/harness-cursor-sdk 0.1.10 · @ai-sdk/harness-clau… |
| reeval | 0.32.0 · node 24.9.0 · typescript evals · darwin/arm64 |
| Runner | local · reeval-corpus |
| Artifacts | evidence |
| Record | [20261204T152819Z_d11e4f0_reeval-corpus_5b8d.json](../20261204T152819Z_d11e4f0_reeval-corpus_5b8d.json) |
| Context | 1 files |

| Path | sha256 |
| --- | --- |
| ~/.agents/skills/house-greeting/SKILL.md | e09034ea26b7 |

> **Warning:** Image reeval-sandbox:cursor-0.1.10 isn't pushed, so an exact rerun needs this machine's image (id 707db4333399).

## Trial index

| ID | Eval | Agent | Environment / Case | Outcome | What happened | Steps | Tools | Time | Cost | Diff | Evidence |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| <a id="trial-cases-ada-fake-plain-docker-1-67d3066d"></a>A1 | cases | fake | plain / Ada | fail | succeeded:grep -q Ahoy greet.js scored 0% | n/a | 1 | 4s | n/a | 2 files, +2 / -0 | [trajectory](./cases-ada-756e9f/fake-plain-docker-98d88a/1/trajectory.jsonl), [diff](./cases-ada-756e9f/fake-plain-docker-98d88a/1/diff.patch), [execs](./cases-ada-756e9f/fake-plain-docker-98d88a/1/execs.jsonl), [workspace](./cases-ada-756e9f/fake-plain-docker-98d88a/1/workspace.tar.gz) |
| <a id="trial-fails-a-grader-and-a-judge-fake-fake-fake-1-0a15d328"></a>A2 | fails-a-grader-and-a-judge | fake | fake | fail | succeeded:grep -q Bonjour greet.js scored 0% | n/a | 1 | 921ms | n/a | 2 files, +2 / -0 | [trajectory](./fails-a-grader-and-a-judge-2e648e/fake-fake-fake-dc13e2/1/trajectory.jsonl), [diff](./fails-a-grader-and-a-judge-2e648e/fake-fake-fake-dc13e2/1/diff.patch), [execs](./fails-a-grader-and-a-judge-2e648e/fake-fake-fake-dc13e2/1/execs.jsonl), [workspace](./fails-a-grader-and-a-judge-2e648e/fake-fake-fake-dc13e2/1/workspace.tar.gz) |
| <a id="trial-skill-fake-plain-docker-1-026c9924"></a>A3 | skill | fake | plain | pass | n/a | n/a | 1 | 4s | n/a | 2 files, +2 / -0 | [diff](./skill-9c53c0/fake-plain-docker-98d88a/1/diff.patch), [workspace](./skill-9c53c0/fake-plain-docker-98d88a/1/workspace.tar.gz) |
| <a id="trial-never-starts-broken-fake-fake-1-f473d78e"></a>A4 | never-starts | broken | fake | infra_error | the fake sandbox fell over | n/a | 0 | 449ms | n/a | not recorded | n/a |
| <a id="trial-cases-ada-fake-with-house-greeting-docker-1-d1909c44"></a>A5 | cases | fake | with-house-greeting / Ada | pass | n/a | n/a | 1 | 4s | n/a | 1 files, +1 / -0 | [trajectory](./cases-ada-756e9f/fake-with-house-greeting-docker-a9116f/1/trajectory.jsonl), [diff](./cases-ada-756e9f/fake-with-house-greeting-docker-a9116f/1/diff.patch), [execs](./cases-ada-756e9f/fake-with-house-greeting-docker-a9116f/1/execs.jsonl), [workspace](./cases-ada-756e9f/fake-with-house-greeting-docker-a9116f/1/workspace.tar.gz) |
| <a id="trial-skill-fake-with-house-greeting-docker-1-95daf7b7"></a>A6 | skill | fake | with-house-greeting | pass | n/a | n/a | 1 | 4s | n/a | 1 files, +1 / -0 | [diff](./skill-9c53c0/fake-with-house-greeting-docker-a9116f/1/diff.patch), [workspace](./skill-9c53c0/fake-with-house-greeting-docker-a9116f/1/workspace.tar.gz) |
| <a id="trial-cases-grace-fake-plain-docker-1-82c26d96"></a>A7 | cases | fake | plain / Grace | fail | succeeded:grep -q Ahoy greet.js scored 0% | n/a | 1 | 5s | n/a | 2 files, +2 / -0 | [trajectory](./cases-grace-113891/fake-plain-docker-98d88a/1/trajectory.jsonl), [diff](./cases-grace-113891/fake-plain-docker-98d88a/1/diff.patch), [execs](./cases-grace-113891/fake-plain-docker-98d88a/1/execs.jsonl), [workspace](./cases-grace-113891/fake-plain-docker-98d88a/1/workspace.tar.gz) |
| <a id="trial-cases-grace-fake-with-house-greeting-docker-1-56cbf060"></a>A8 | cases | fake | with-house-greeting / Grace | pass | n/a | n/a | 1 | 4s | n/a | 1 files, +1 / -0 | [trajectory](./cases-grace-113891/fake-with-house-greeting-docker-a9116f/1/trajectory.jsonl), [diff](./cases-grace-113891/fake-with-house-greeting-docker-a9116f/1/diff.patch), [execs](./cases-grace-113891/fake-with-house-greeting-docker-a9116f/1/execs.jsonl), [workspace](./cases-grace-113891/fake-with-house-greeting-docker-a9116f/1/workspace.tar.gz) |
| <a id="trial-writes-greet-js-fake-fake-fake-1-315d3e0e"></a>A9 | writes-greet-js | fake | fake | pass | n/a | n/a | 1 | 735ms | n/a | 2 files, +2 / -0 | [diff](./writes-greet-js-b165c7/fake-fake-fake-dc13e2/1/diff.patch), [workspace](./writes-greet-js-b165c7/fake-fake-fake-dc13e2/1/workspace.tar.gz) |
| <a id="trial-skill-fake-plain-docker-2-feddbfa4"></a>A10 | skill | fake | plain | pass | n/a | n/a | 1 | 4s | n/a | 2 files, +2 / -0 | [diff](./skill-9c53c0/fake-plain-docker-98d88a/2/diff.patch), [workspace](./skill-9c53c0/fake-plain-docker-98d88a/2/workspace.tar.gz) |
| <a id="trial-skill-fake-with-house-greeting-docker-2-eaec386a"></a>A11 | skill | fake | with-house-greeting | pass | n/a | n/a | 1 | 4s | n/a | 1 files, +1 / -0 | [diff](./skill-9c53c0/fake-with-house-greeting-docker-a9116f/2/diff.patch), [workspace](./skill-9c53c0/fake-with-house-greeting-docker-a9116f/2/workspace.tar.gz) |
| <a id="trial-skill-fake-plain-docker-3-28d1fff7"></a>A12 | skill | fake | plain | pass | n/a | n/a | 1 | 3s | n/a | 2 files, +2 / -0 | [diff](./skill-9c53c0/fake-plain-docker-98d88a/3/diff.patch), [workspace](./skill-9c53c0/fake-plain-docker-98d88a/3/workspace.tar.gz) |
| <a id="trial-skill-fake-with-house-greeting-docker-3-2ce5a2c1"></a>A13 | skill | fake | with-house-greeting | pass | n/a | n/a | 1 | 3s | n/a | 1 files, +1 / -0 | [diff](./skill-9c53c0/fake-with-house-greeting-docker-a9116f/3/diff.patch), [workspace](./skill-9c53c0/fake-with-house-greeting-docker-a9116f/3/workspace.tar.gz) |
| <a id="trial-skill-fake-plain-docker-4-08a05bdd"></a>A14 | skill | fake | plain | pass | n/a | n/a | 1 | 3s | n/a | 2 files, +2 / -0 | [diff](./skill-9c53c0/fake-plain-docker-98d88a/4/diff.patch), [workspace](./skill-9c53c0/fake-plain-docker-98d88a/4/workspace.tar.gz) |
| <a id="trial-skill-fake-with-house-greeting-docker-4-3f921778"></a>A15 | skill | fake | with-house-greeting | pass | n/a | n/a | 1 | 2s | n/a | 1 files, +1 / -0 | [diff](./skill-9c53c0/fake-with-house-greeting-docker-a9116f/4/diff.patch), [workspace](./skill-9c53c0/fake-with-house-greeting-docker-a9116f/4/workspace.tar.gz) |
