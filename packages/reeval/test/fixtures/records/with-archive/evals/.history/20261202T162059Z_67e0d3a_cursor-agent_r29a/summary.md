# Run 20261202T162059Z_67e0d3a_cursor-agent_r29a

2 of 2 counted trials passed, 1 infra errors. 12s wall time. No USD cost recorded. 67e0d3a.

Run `20261202T162059Z_67e0d3a_cursor-agent_r29a` by cursor-agent, 2026-12-02, reeval 0.31.0, varying trials per cell.

> [!WARNING]
> Integrity: read these before the results.
>
> - 4 counted trials reported no token usage; token medians omit them. [A1](./cases-ada-756e9f/fake-plain-docker-98d88a/1/trajectory.jsonl), [A2](./cases-ada-756e9f/fake-with-house-greeting-docker-a9116f/1/trajectory.jsonl), [A3](./cases-grace-113891/fake-plain-docker-98d88a/1/trajectory.jsonl), [A4](./cases-grace-113891/fake-with-house-greeting-docker-a9116f/1/trajectory.jsonl)
> - 1 counted trial reported no token usage; token medians omit them. [A5](./fails-a-grader-and-a-judge-2e648e/fake-fake-fake-dc13e2/1/trajectory.jsonl)
> - 8 counted trials reported no token usage; token medians omit them. [A7](./skill-9c53c0/fake-plain-docker-98d88a/1/diff.patch), [A9](./skill-9c53c0/fake-plain-docker-98d88a/2/diff.patch), [A12](./skill-9c53c0/fake-plain-docker-98d88a/3/diff.patch), [A14](./skill-9c53c0/fake-plain-docker-98d88a/4/diff.patch), [A8](./skill-9c53c0/fake-with-house-greeting-docker-a9116f/1/diff.patch), [A10](./skill-9c53c0/fake-with-house-greeting-docker-a9116f/2/diff.patch), [A13](./skill-9c53c0/fake-with-house-greeting-docker-a9116f/3/diff.patch), [A15](./skill-9c53c0/fake-with-house-greeting-docker-a9116f/4/diff.patch)
> - 1 counted trial reported no token usage; token medians omit them. [A11](./writes-greet-js-b165c7/fake-fake-fake-dc13e2/1/diff.patch)

## Summary

| Evaluation | Shape / environments | Primary result | Effort |
| --- | --- | --- | --- |
| [cases](#cases) | ab; 2 prompts, 1 coding harness, 2 environments, 4 trials | with-house-greeting vs plain: +100 pts pass rate (100% vs 0%) | not reported |
| [fails-a-grader-and-a-judge](#fails-a-grader-and-a-judge) | task; 1 coding harness, 1 trial | 0% (0/1) (report-only) | not reported |
| [greets-in-welsh](#greets-in-welsh) | task; 1 coding harness, 0 trials | skipped | not reported |
| [is-skipped-for-now](#is-skipped-for-now) | task; 1 coding harness, 0 trials | skipped | not reported |
| [never-starts](#never-starts) | task; 1 coding harness, 1 trial | infra error (infra error) | not reported |
| [skill](#skill) | ab; 1 coding harness, 2 environments, 8 trials | with-house-greeting vs plain: ±0 pts pass rate (100% vs 100%) | not reported |
| [writes-greet-js](#writes-greet-js) | task; 1 coding harness, 1 trial | 100% (1/1) (report-only) | not reported |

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

### Cell metrics

Gates: allPass() passed; minLift(0.2) failed.

| Variant | Pass rate | pass^2 | pass@2 | Steps | Tools | Time | Cost / pass |
| --- | --- | --- | --- | --- | --- | --- | --- |
| plain | 0% (0/2) | 0% | 0% | n/a | (1) | (4s) | n/a |
| with-house-greeting | 100% (2/2) | 100% | 100% | n/a | 1 | 3s | n/a |

### Baseline vs. variants

- **plain** (`sha256:eca09e8f139fb2456ce711a4f177ce81d9a5fdef6f8cdc80e9746ba8c5a9aae9`): baseline
- **with-house-greeting** (`sha256:7b5dd0e29b0dce7a2b796abca66e941ba97b932c7ddbf22e4efc09f381b2a5f7`): variant: with-house-greeting

| Environment | Pass rate | Lift | Pass-rate verdict | Tokens | Tool calls | Turns | Cost | Agent time | Files changed | Lines added | Lines removed |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| plain | 0% | n/a | Baseline | not reported | 1 | 1 | not reported | 0.3s | 2 | 2 | 0 |
| with-house-greeting | 100% | +100 pts | Too few trials | not reported | 1 (±0%) | 1 (±0%) | not reported | 0.1s (-56%) | 1 (-50%) | 1 (-50%) | 0 |

### Effort by coding harness

| Coding harness | Environment | Pass rate | Tokens | Tool calls | Turns | Cost | Agent time | Files changed | Lines added | Lines removed |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| fake | plain | 0% | not reported | 1 | 1 | not reported | 0.3s | 2 | 2 | 0 |
| fake | with-house-greeting | 100% | not reported | 1 (±0%) | 1 (±0%) | not reported | 0.1s (-56%) | 1 (-50%) | 1 (-50%) | 0 |

### Failures and caveats

| Kind | Label | At | Count | Trials |
| --- | --- | --- | --- | --- |
| error | score 0.00 below 1: succeeded:grep -q Ahoy greet.js scored 0.00 | n/a | 2 of 4 | [A1](./cases-ada-756e9f/fake-plain-docker-98d88a/1/trajectory.jsonl), [A3](./cases-grace-113891/fake-plain-docker-98d88a/1/trajectory.jsonl) |

## fails-a-grader-and-a-judge

`evals/fails-a-grader-and-a-judge.eval.ts`. Task. 1 coding harness, 1 trial.

**0% (0/1)** (report-only)

Report only: ungated, never fails the run. 1 counted trial, 1 coding harness.

### Cell metrics

Gates: report-only.

| Agent | Pass rate | Steps | Tools | Time | Cost / pass |
| --- | --- | --- | --- | --- | --- |
| fake | 0% (0/1) | n/a | (1) | (182ms) | n/a |

### Failures and caveats

| Kind | Label | At | Count | Trials |
| --- | --- | --- | --- | --- |
| error | score 0.50 below 1: succeeded:grep -q Bonjour greet.js scored 0.00 | n/a | 1 of 1 | [A5](./fails-a-grader-and-a-judge-2e648e/fake-fake-fake-dc13e2/1/trajectory.jsonl) |

## greets-in-welsh

`evals/greets-in-welsh.eval.ts`. Task. 1 coding harness, 0 trials.

**skipped**

Not run.

### Cell metrics

Gates: report-only.

| Agent | Pass rate | Steps | Tools | Time | Cost / pass |
| --- | --- | --- | --- | --- | --- |
| fake | n/a | n/a | n/a | n/a | n/a |

## is-skipped-for-now

`evals/is-skipped-for-now.eval.ts`. Task. 1 coding harness, 0 trials.

**skipped**

Not run.

### Cell metrics

Gates: report-only.

| Agent | Pass rate | Steps | Tools | Time | Cost / pass |
| --- | --- | --- | --- | --- | --- |
| fake | n/a | n/a | n/a | n/a | n/a |

## never-starts

`evals/never-starts.eval.ts`. Task. 1 coding harness, 1 trial.

**infra error** (infra error)

No trial counted: each ended in an infra error.

### Cell metrics

Gates: report-only.

| Agent | Pass rate | Steps | Tools | Time | Cost / pass |
| --- | --- | --- | --- | --- | --- |
| broken | n/a | n/a | n/a | n/a | n/a |

### Failures and caveats

| Kind | Label | At | Count | Trials |
| --- | --- | --- | --- | --- |
| infra-error | the fake sandbox fell over | n/a | 1 of 1 | [A6](#trial-never-starts-broken-fake-fake-1-f473d78e) |

## skill

`evals/skill.eval.ts`. A/B. 1 coding harness, 2 environments, 8 trials.

with-house-greeting against the plain baseline

**with-house-greeting vs plain: ±0 pts pass rate (100% vs 100%)**

n = 4 vs 4 counted trials. 95% CI -49 pts to +49 pts. The interval spans 0: within noise.

### Cell metrics

Gates: report-only.

| Variant | Pass rate | pass^4 | pass@3 | Steps | Tools | Time | Cost / pass |
| --- | --- | --- | --- | --- | --- | --- | --- |
| plain | 100% (4/4) | 100% | 100% | n/a | 1 | 3s | n/a |
| with-house-greeting | 100% (4/4) | 100% | 100% | n/a | 1 | 3s | n/a |

### Baseline vs. variants

- **plain** (`sha256:eca09e8f139fb2456ce711a4f177ce81d9a5fdef6f8cdc80e9746ba8c5a9aae9`): baseline
- **with-house-greeting** (`sha256:7b5dd0e29b0dce7a2b796abca66e941ba97b932c7ddbf22e4efc09f381b2a5f7`): variant: with-house-greeting

| Environment | Pass rate | Lift | Pass-rate verdict | Tokens | Tool calls | Turns | Cost | Agent time | Files changed | Lines added | Lines removed |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| plain | 100% | n/a | Baseline | not reported | 1 | 1 | not reported | 0.3s | 2 | 2 | 0 |
| with-house-greeting | 100% | ±0 pts | Within noise | not reported | 1 (±0%) | 1 (±0%) | not reported | 0.1s (-51%) | 1 (-50%) | 1 (-50%) | 0 |

### Effort by coding harness

| Coding harness | Environment | Pass rate | Tokens | Tool calls | Turns | Cost | Agent time | Files changed | Lines added | Lines removed |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| fake | plain | 100% | not reported | 1 | 1 | not reported | 0.3s | 2 | 2 | 0 |
| fake | with-house-greeting | 100% | not reported | 1 (±0%) | 1 (±0%) | not reported | 0.1s (-51%) | 1 (-50%) | 1 (-50%) | 0 |

### Choices (report-only): Does the greeting use the house style?

no 4, yes 4

| Environment | Prompt | Coding harness | no | yes | Trials |
| --- | --- | --- | --- | --- | --- |
| plain | n/a | fake | 4 | 0 | 4 |
| with-house-greeting | n/a | fake | 0 | 4 | 4 |

#### Pass rate by pick

| Pick | Pass rate | n |
| --- | --- | --- |
| no | 100% | 4 |
| yes | 100% | 4 |

### Pairwise review

| Question | Cut | A | B | A wins | B wins | Ties | Pairs |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Which greeting reads more like our house style? | within | plain | with-house-greeting | 0 | 8 | 0 | 8 |

### Answers (report-only): How did the agent pick its greeting?

8 of 8 answered.

- It followed the prompt. ([A7, fake](./skill-9c53c0/fake-plain-docker-98d88a/1/diff.patch))
- It followed the prompt. ([A9, fake](./skill-9c53c0/fake-plain-docker-98d88a/2/diff.patch))
- It followed the prompt. ([A12, fake](./skill-9c53c0/fake-plain-docker-98d88a/3/diff.patch))
- It followed the prompt. ([A14, fake](./skill-9c53c0/fake-plain-docker-98d88a/4/diff.patch))
- It followed the prompt. ([A8, fake](./skill-9c53c0/fake-with-house-greeting-docker-a9116f/1/diff.patch))
- It followed the prompt. ([A10, fake](./skill-9c53c0/fake-with-house-greeting-docker-a9116f/2/diff.patch))
- It followed the prompt. ([A13, fake](./skill-9c53c0/fake-with-house-greeting-docker-a9116f/3/diff.patch))
- It followed the prompt. ([A15, fake](./skill-9c53c0/fake-with-house-greeting-docker-a9116f/4/diff.patch))

## writes-greet-js

`evals/writes-greet-js.eval.ts`. Task. 1 coding harness, 1 trial.

**100% (1/1)** (report-only)

Report only: ungated, never fails the run. 1 counted trial, 1 coding harness.

### Cell metrics

Gates: report-only.

| Agent | Pass rate | Steps | Tools | Time | Cost / pass |
| --- | --- | --- | --- | --- | --- |
| fake | 100% (1/1) | n/a | 1 | 150ms | n/a |

## State

| Field | Value |
| --- | --- |
| Executed at | 67e0d3ae6e1a on master, clean (the commit that adds this record is later) |
| Lockfiles | none found |
| Images | reeval-sandbox:cursor-0.1.9 · id 636003a969ce · no registry digest (built locally) · CLI @cursor/sdk 1.0.40 |
| Agents | broken, fake (served fake-1[fast=true]) |
| Resources | docker 2 vCPU 4.0 GiB: 12 trials · CPU 1.8 s (avg 0.22, peak 0.24 cores) · memory peak 21 MiB |
| Environments | fake eca09e8f139f; plain eca09e8f139f; with-house-greeting 7b5dd0e29b0d · skills house-greeting |
| Judge | fake · threshold 0.8 · version 0899605ae6f9 |
| Packages | jiti 2.7.0 · @reeval/harness-antigravity 0.1.17 · @reeval/harness-opencode 0.2.16 · @reeval/harness-goose 0.1.17 · @reeval/harness-pi 0.2.10 · @reeval/harness-cursor-sdk 0.1.9 · @ai-sdk/harness-claud… |
| reeval | 0.31.0 · node 26.13.0 · typescript evals · linux/x64 |
| Runner | local · cursor-agent |
| Artifacts | evidence |
| Record | [20261202T162059Z_67e0d3a_cursor-agent_r29a.json](../20261202T162059Z_67e0d3a_cursor-agent_r29a.json) |
| Context | 1 files |

| Path | sha256 |
| --- | --- |
| ~/.agents/skills/house-greeting/SKILL.md | e09034ea26b7 |

> **Warning:** Image reeval-sandbox:cursor-0.1.9 isn't pushed, so an exact rerun needs this machine's image (id 636003a969ce).

## Trial index

| ID | Eval | Agent | Environment / Case | Outcome | What happened | Steps | Tools | Time | Cost | Diff | Evidence |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| <a id="trial-cases-ada-fake-plain-docker-1-67d3066d"></a>A1 | cases | fake | plain / Ada | fail | succeeded:grep -q Ahoy greet.js scored 0% | n/a | 1 | 4s | n/a | 2 files, +2 / -0 | [trajectory](./cases-ada-756e9f/fake-plain-docker-98d88a/1/trajectory.jsonl), [diff](./cases-ada-756e9f/fake-plain-docker-98d88a/1/diff.patch), [execs](./cases-ada-756e9f/fake-plain-docker-98d88a/1/execs.jsonl), [workspace](./cases-ada-756e9f/fake-plain-docker-98d88a/1/workspace.tar.gz) |
| <a id="trial-cases-ada-fake-with-house-greeting-docker-1-d1909c44"></a>A2 | cases | fake | with-house-greeting / Ada | pass | n/a | n/a | 1 | 3s | n/a | 1 files, +1 / -0 | [trajectory](./cases-ada-756e9f/fake-with-house-greeting-docker-a9116f/1/trajectory.jsonl), [diff](./cases-ada-756e9f/fake-with-house-greeting-docker-a9116f/1/diff.patch), [execs](./cases-ada-756e9f/fake-with-house-greeting-docker-a9116f/1/execs.jsonl), [workspace](./cases-ada-756e9f/fake-with-house-greeting-docker-a9116f/1/workspace.tar.gz) |
| <a id="trial-cases-grace-fake-plain-docker-1-82c26d96"></a>A3 | cases | fake | plain / Grace | fail | succeeded:grep -q Ahoy greet.js scored 0% | n/a | 1 | 4s | n/a | 2 files, +2 / -0 | [trajectory](./cases-grace-113891/fake-plain-docker-98d88a/1/trajectory.jsonl), [diff](./cases-grace-113891/fake-plain-docker-98d88a/1/diff.patch), [execs](./cases-grace-113891/fake-plain-docker-98d88a/1/execs.jsonl), [workspace](./cases-grace-113891/fake-plain-docker-98d88a/1/workspace.tar.gz) |
| <a id="trial-cases-grace-fake-with-house-greeting-docker-1-56cbf060"></a>A4 | cases | fake | with-house-greeting / Grace | pass | n/a | n/a | 1 | 3s | n/a | 1 files, +1 / -0 | [trajectory](./cases-grace-113891/fake-with-house-greeting-docker-a9116f/1/trajectory.jsonl), [diff](./cases-grace-113891/fake-with-house-greeting-docker-a9116f/1/diff.patch), [execs](./cases-grace-113891/fake-with-house-greeting-docker-a9116f/1/execs.jsonl), [workspace](./cases-grace-113891/fake-with-house-greeting-docker-a9116f/1/workspace.tar.gz) |
| <a id="trial-fails-a-grader-and-a-judge-fake-fake-fake-1-0a15d328"></a>A5 | fails-a-grader-and-a-judge | fake | fake | fail | succeeded:grep -q Bonjour greet.js scored 0% | n/a | 1 | 182ms | n/a | 2 files, +2 / -0 | [trajectory](./fails-a-grader-and-a-judge-2e648e/fake-fake-fake-dc13e2/1/trajectory.jsonl), [diff](./fails-a-grader-and-a-judge-2e648e/fake-fake-fake-dc13e2/1/diff.patch), [execs](./fails-a-grader-and-a-judge-2e648e/fake-fake-fake-dc13e2/1/execs.jsonl), [workspace](./fails-a-grader-and-a-judge-2e648e/fake-fake-fake-dc13e2/1/workspace.tar.gz) |
| <a id="trial-never-starts-broken-fake-fake-1-f473d78e"></a>A6 | never-starts | broken | fake | infra_error | the fake sandbox fell over | n/a | 0 | 85ms | n/a | not recorded | n/a |
| <a id="trial-skill-fake-plain-docker-1-026c9924"></a>A7 | skill | fake | plain | pass | n/a | n/a | 1 | 3s | n/a | 2 files, +2 / -0 | [diff](./skill-9c53c0/fake-plain-docker-98d88a/1/diff.patch), [workspace](./skill-9c53c0/fake-plain-docker-98d88a/1/workspace.tar.gz), [q1](./skill-9c53c0/fake-plain-docker-98d88a/1/questions/3.json), [q2](./skill-9c53c0/fake-plain-docker-98d88a/1/questions/4.json) |
| <a id="trial-skill-fake-with-house-greeting-docker-1-95daf7b7"></a>A8 | skill | fake | with-house-greeting | pass | n/a | n/a | 1 | 3s | n/a | 1 files, +1 / -0 | [diff](./skill-9c53c0/fake-with-house-greeting-docker-a9116f/1/diff.patch), [workspace](./skill-9c53c0/fake-with-house-greeting-docker-a9116f/1/workspace.tar.gz), [q1](./skill-9c53c0/fake-with-house-greeting-docker-a9116f/1/questions/3.json), [q2](./skill-9c53c0/fake-with-house-greeting-docker-a9116f/1/questions/4.json) |
| <a id="trial-skill-fake-plain-docker-2-feddbfa4"></a>A9 | skill | fake | plain | pass | n/a | n/a | 1 | 3s | n/a | 2 files, +2 / -0 | [diff](./skill-9c53c0/fake-plain-docker-98d88a/2/diff.patch), [workspace](./skill-9c53c0/fake-plain-docker-98d88a/2/workspace.tar.gz), [q1](./skill-9c53c0/fake-plain-docker-98d88a/2/questions/3.json), [q2](./skill-9c53c0/fake-plain-docker-98d88a/2/questions/4.json) |
| <a id="trial-skill-fake-with-house-greeting-docker-2-eaec386a"></a>A10 | skill | fake | with-house-greeting | pass | n/a | n/a | 1 | 3s | n/a | 1 files, +1 / -0 | [diff](./skill-9c53c0/fake-with-house-greeting-docker-a9116f/2/diff.patch), [workspace](./skill-9c53c0/fake-with-house-greeting-docker-a9116f/2/workspace.tar.gz), [q1](./skill-9c53c0/fake-with-house-greeting-docker-a9116f/2/questions/3.json), [q2](./skill-9c53c0/fake-with-house-greeting-docker-a9116f/2/questions/4.json) |
| <a id="trial-writes-greet-js-fake-fake-fake-1-315d3e0e"></a>A11 | writes-greet-js | fake | fake | pass | n/a | n/a | 1 | 150ms | n/a | 2 files, +2 / -0 | [diff](./writes-greet-js-b165c7/fake-fake-fake-dc13e2/1/diff.patch), [workspace](./writes-greet-js-b165c7/fake-fake-fake-dc13e2/1/workspace.tar.gz) |
| <a id="trial-skill-fake-plain-docker-3-28d1fff7"></a>A12 | skill | fake | plain | pass | n/a | n/a | 1 | 3s | n/a | 2 files, +2 / -0 | [diff](./skill-9c53c0/fake-plain-docker-98d88a/3/diff.patch), [workspace](./skill-9c53c0/fake-plain-docker-98d88a/3/workspace.tar.gz), [q1](./skill-9c53c0/fake-plain-docker-98d88a/3/questions/3.json), [q2](./skill-9c53c0/fake-plain-docker-98d88a/3/questions/4.json) |
| <a id="trial-skill-fake-with-house-greeting-docker-3-2ce5a2c1"></a>A13 | skill | fake | with-house-greeting | pass | n/a | n/a | 1 | 3s | n/a | 1 files, +1 / -0 | [diff](./skill-9c53c0/fake-with-house-greeting-docker-a9116f/3/diff.patch), [workspace](./skill-9c53c0/fake-with-house-greeting-docker-a9116f/3/workspace.tar.gz), [q1](./skill-9c53c0/fake-with-house-greeting-docker-a9116f/3/questions/3.json), [q2](./skill-9c53c0/fake-with-house-greeting-docker-a9116f/3/questions/4.json) |
| <a id="trial-skill-fake-plain-docker-4-08a05bdd"></a>A14 | skill | fake | plain | pass | n/a | n/a | 1 | 3s | n/a | 2 files, +2 / -0 | [diff](./skill-9c53c0/fake-plain-docker-98d88a/4/diff.patch), [workspace](./skill-9c53c0/fake-plain-docker-98d88a/4/workspace.tar.gz), [q1](./skill-9c53c0/fake-plain-docker-98d88a/4/questions/3.json), [q2](./skill-9c53c0/fake-plain-docker-98d88a/4/questions/4.json) |
| <a id="trial-skill-fake-with-house-greeting-docker-4-3f921778"></a>A15 | skill | fake | with-house-greeting | pass | n/a | n/a | 1 | 3s | n/a | 1 files, +1 / -0 | [diff](./skill-9c53c0/fake-with-house-greeting-docker-a9116f/4/diff.patch), [workspace](./skill-9c53c0/fake-with-house-greeting-docker-a9116f/4/workspace.tar.gz), [q1](./skill-9c53c0/fake-with-house-greeting-docker-a9116f/4/questions/3.json), [q2](./skill-9c53c0/fake-with-house-greeting-docker-a9116f/4/questions/4.json) |
