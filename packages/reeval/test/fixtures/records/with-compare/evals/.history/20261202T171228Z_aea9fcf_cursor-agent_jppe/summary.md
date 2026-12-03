# Run 20261202T171228Z_aea9fcf_cursor-agent_jppe

5 of 8 counted trials passed. 2s wall time. No USD cost recorded. aea9fcf.

Run `20261202T171228Z_aea9fcf_cursor-agent_jppe` by cursor-agent, 2026-12-02, reeval 0.31.0, varying trials per cell.

> [!WARNING]
> Integrity: read these before the results.
>
> - 1 counted trial reported no token usage; token medians omit them. [A1](./billing-0c95c7/fake-with-doc-fake-ff0b8e/1/diff.patch)
> - 3 counted trials reported no token usage; token medians omit them. [A2](./buttons-reset-79947d/fake-fake-70e87d/1/diff.patch), [A3](./buttons-double-03e95a/fake-fake-70e87d/1/trajectory.jsonl), [A4](./buttons-clear-52e7ab/fake-fake-70e87d/1/diff.patch)
> - 1 counted trial reported no token usage; token medians omit them. [A5](./greets-in-french-716bd9/fake-fake-70e87d/1/trajectory.jsonl)
> - 1 counted trial reported no token usage; token medians omit them. [A6](./greets-in-the-house-style-764206/fake-fake-70e87d/1/diff.patch)
> - 1 counted trial reported no token usage; token medians omit them. [A7](./side-base-b5dc66/fake-fake-70e87d/1/trajectory.jsonl)
> - 1 counted trial reported no token usage; token medians omit them. [A8](./writes-greet-js-b165c7/fake-fake-70e87d/1/diff.patch)

## Summary

| Evaluation | Shape / environments | Primary result | Effort |
| --- | --- | --- | --- |
| [billing](#billing) | task; 1 coding harness, 1 trial | 100% (1/1) (gate: allPass() passed) | not reported |
| [buttons](#buttons) | task; 3 prompts, 1 coding harness, 3 trials | 67% (2/3) (gate: allPass() failed) | not reported |
| [greets-in-french](#greets-in-french) | task; 1 coding harness, 1 trial | 0% (0/1) (gate: allPass() failed) | not reported |
| [greets-in-the-house-style](#greets-in-the-house-style) | task; 1 coding harness, 1 trial | 100% (1/1) (gate: allPass() passed) | not reported |
| [side-base](#side-base) | task; 1 coding harness, 1 trial | 0% (0/1) (gate: allPass() failed) | not reported |
| [writes-greet-js](#writes-greet-js) | task; 1 coding harness, 1 trial | 100% (1/1) (gate: allPass() passed) | not reported |

## billing

`evals/billing.eval.ts`. Task. 1 coding harness, 1 trial.

**100% (1/1)** (gate: allPass() passed)

All gates passed. 1 counted trial, 1 coding harness.

### Cell metrics

Gates: allPass() passed.

| Agent | Pass rate | Steps | Tools | Time | Cost / pass |
| --- | --- | --- | --- | --- | --- |
| fake | 100% (1/1) | n/a | 0 | 111ms | n/a |

## buttons

`evals/buttons.eval.ts`. Task. 3 prompts, 1 coding harness, 3 trials.

**67% (2/3)** (gate: allPass() failed)

Failed gate. 3 counted trials over 3 cases, 1 coding harness.

### Cell metrics

Gates: allPass() failed.

| Agent | Pass rate | pass^3 | pass@3 | Steps | Tools | Time | Cost / pass |
| --- | --- | --- | --- | --- | --- | --- | --- |
| fake | 67% (2/3) | 0% | 100% | n/a | 0 | 159ms | n/a |

### Failures and caveats

| Kind | Label | At | Count | Trials |
| --- | --- | --- | --- | --- |
| error | score 0.00 below 1: succeeded:build scored 0.00; succeeded:types errored: the task ran no c.exec labeled or running "types" (it ran "build") | n/a | 1 of 3 | [A3](./buttons-double-03e95a/fake-fake-70e87d/1/trajectory.jsonl) |

## greets-in-french

`evals/greets-in-french.eval.ts`. Task. 1 coding harness, 1 trial.

**0% (0/1)** (gate: allPass() failed)

Failed gate. 1 counted trial, 1 coding harness.

### Cell metrics

Gates: allPass() failed.

| Agent | Pass rate | Steps | Tools | Time | Cost / pass |
| --- | --- | --- | --- | --- | --- |
| fake | 0% (0/1) | n/a | (0) | (138ms) | n/a |

### Failures and caveats

| Kind | Label | At | Count | Trials |
| --- | --- | --- | --- | --- |
| error | score 0.00 below 1: succeeded:french greeting (required) scored 0.00; succeeded:informal greeting scored 0.00 | n/a | 1 of 1 | [A5](./greets-in-french-716bd9/fake-fake-70e87d/1/trajectory.jsonl) |

## greets-in-the-house-style

`evals/greets-in-the-house-style.eval.ts`. Task. 1 coding harness, 1 trial.

**100% (1/1)** (gate: allPass() passed)

All gates passed. 1 counted trial, 1 coding harness.

### Cell metrics

Gates: allPass() passed.

| Agent | Pass rate | Steps | Tools | Time | Cost / pass |
| --- | --- | --- | --- | --- | --- |
| fake | 100% (1/1) | n/a | 0 | 143ms | n/a |

## side-base

`evals/side-base.eval.ts`. Task. 1 coding harness, 1 trial.

**0% (0/1)** (gate: allPass() failed)

Failed gate. 1 counted trial, 1 coding harness.

### Cell metrics

Gates: allPass() failed.

| Agent | Pass rate | Steps | Tools | Time | Cost / pass |
| --- | --- | --- | --- | --- | --- |
| fake | 0% (0/1) | n/a | (0) | (101ms) | n/a |

### Failures and caveats

| Kind | Label | At | Count | Trials |
| --- | --- | --- | --- | --- |
| error | score 0.00 below 1: succeeded:german greeting scored 0.00 | n/a | 1 of 1 | [A7](./side-base-b5dc66/fake-fake-70e87d/1/trajectory.jsonl) |

## writes-greet-js

`evals/writes-greet-js.eval.ts`. Task. 1 coding harness, 1 trial.

**100% (1/1)** (gate: allPass() passed)

All gates passed. 1 counted trial, 1 coding harness.

### Cell metrics

Gates: allPass() passed.

| Agent | Pass rate | Steps | Tools | Time | Cost / pass |
| --- | --- | --- | --- | --- | --- |
| fake | 100% (1/1) | n/a | 0 | 85ms | n/a |

## State

| Field | Value |
| --- | --- |
| Executed at | aea9fcfcfe90 on main, clean (the commit that adds this record is later) |
| Lockfiles | none found |
| Images | none (fake sandbox) |
| Agents | fake |
| Environments | with-doc 007345e67fac |
| Judge | none by default · threshold 0.8 · version 1f259248a52c |
| Packages | jiti 2.7.0 · @reeval/harness-antigravity 0.1.17 · @reeval/harness-opencode 0.2.16 · @reeval/harness-goose 0.1.17 · @reeval/harness-pi 0.2.10 · @reeval/harness-cursor-sdk 0.1.9 · @ai-sdk/harness-claud… |
| reeval | 0.31.0 · node 26.13.0 · typescript evals · linux/x64 |
| Runner | local · cursor-agent |
| Artifacts | evidence |
| Record | [20261202T171228Z_aea9fcf_cursor-agent_jppe.json](../20261202T171228Z_aea9fcf_cursor-agent_jppe.json) |

## Trial index

| ID | Eval | Agent | Environment / Case | Outcome | What happened | Steps | Tools | Time | Cost | Diff | Evidence |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| <a id="trial-billing-fake-with-doc-fake-1-715bcfba"></a>A1 | billing | fake | with-doc | pass | n/a | n/a | 0 | 111ms | n/a | 1 files, +1 / -0 | [diff](./billing-0c95c7/fake-with-doc-fake-ff0b8e/1/diff.patch), [execs](./billing-0c95c7/fake-with-doc-fake-ff0b8e/1/execs.jsonl), [workspace](./billing-0c95c7/fake-with-doc-fake-ff0b8e/1/workspace.tar.gz) |
| <a id="trial-buttons-reset-fake-fake-1-79b4258d"></a>A2 | buttons | fake | - / reset | pass | n/a | n/a | 0 | 161ms | n/a | 1 files, +1 / -0 | [diff](./buttons-reset-79947d/fake-fake-70e87d/1/diff.patch), [execs](./buttons-reset-79947d/fake-fake-70e87d/1/execs.jsonl), [workspace](./buttons-reset-79947d/fake-fake-70e87d/1/workspace.tar.gz) |
| <a id="trial-buttons-double-fake-fake-1-58579e4c"></a>A3 | buttons | fake | - / double | fail | the task ran no c.exec labeled or running "types" (it ran "build") | n/a | 0 | 153ms | n/a | 1 files, +1 / -0 | [trajectory](./buttons-double-03e95a/fake-fake-70e87d/1/trajectory.jsonl), [diff](./buttons-double-03e95a/fake-fake-70e87d/1/diff.patch), [execs](./buttons-double-03e95a/fake-fake-70e87d/1/execs.jsonl), [workspace](./buttons-double-03e95a/fake-fake-70e87d/1/workspace.tar.gz) |
| <a id="trial-buttons-clear-fake-fake-1-9076d506"></a>A4 | buttons | fake | - / clear | pass | n/a | n/a | 0 | 157ms | n/a | 1 files, +1 / -0 | [diff](./buttons-clear-52e7ab/fake-fake-70e87d/1/diff.patch), [execs](./buttons-clear-52e7ab/fake-fake-70e87d/1/execs.jsonl), [workspace](./buttons-clear-52e7ab/fake-fake-70e87d/1/workspace.tar.gz) |
| <a id="trial-greets-in-french-fake-fake-1-d9d28134"></a>A5 | greets-in-french | fake | - | fail | succeeded:french greeting scored 0% | n/a | 0 | 138ms | n/a | 1 files, +1 / -0 | [trajectory](./greets-in-french-716bd9/fake-fake-70e87d/1/trajectory.jsonl), [diff](./greets-in-french-716bd9/fake-fake-70e87d/1/diff.patch), [execs](./greets-in-french-716bd9/fake-fake-70e87d/1/execs.jsonl), [workspace](./greets-in-french-716bd9/fake-fake-70e87d/1/workspace.tar.gz) |
| <a id="trial-greets-in-the-house-style-fake-fake-1-33d05863"></a>A6 | greets-in-the-house-style | fake | - | pass | n/a | n/a | 0 | 143ms | n/a | 1 files, +1 / -0 | [diff](./greets-in-the-house-style-764206/fake-fake-70e87d/1/diff.patch), [execs](./greets-in-the-house-style-764206/fake-fake-70e87d/1/execs.jsonl), [workspace](./greets-in-the-house-style-764206/fake-fake-70e87d/1/workspace.tar.gz) |
| <a id="trial-side-base-fake-fake-1-36838fb7"></a>A7 | side-base | fake | - | fail | succeeded:german greeting scored 0% | n/a | 0 | 101ms | n/a | 1 files, +1 / -0 | [trajectory](./side-base-b5dc66/fake-fake-70e87d/1/trajectory.jsonl), [diff](./side-base-b5dc66/fake-fake-70e87d/1/diff.patch), [execs](./side-base-b5dc66/fake-fake-70e87d/1/execs.jsonl), [workspace](./side-base-b5dc66/fake-fake-70e87d/1/workspace.tar.gz) |
| <a id="trial-writes-greet-js-fake-fake-1-8228ec94"></a>A8 | writes-greet-js | fake | - | pass | n/a | n/a | 0 | 85ms | n/a | 1 files, +1 / -0 | [diff](./writes-greet-js-b165c7/fake-fake-70e87d/1/diff.patch), [workspace](./writes-greet-js-b165c7/fake-fake-70e87d/1/workspace.tar.gz) |
