# Run 20261202T171231Z_aea9fcf_cursor-agent_skq2

4 of 8 counted trials passed. 2s wall time. No USD cost recorded. aea9fcf.

Run `20261202T171231Z_aea9fcf_cursor-agent_skq2` by cursor-agent, 2026-12-02, reeval 0.31.0, varying trials per cell.

> [!WARNING]
> Integrity: read these before the results.
>
> - 1 counted trial reported no token usage; token medians omit them. [A1](./billing-0c95c7/fake-with-doc-fake-ff0b8e/1/trajectory.jsonl)
> - 3 counted trials reported no token usage; token medians omit them. [A2](./buttons-reset-79947d/fake-fake-70e87d/1/diff.patch), [A3](./buttons-double-03e95a/fake-fake-70e87d/1/diff.patch), [A4](./buttons-clear-52e7ab/fake-fake-70e87d/1/diff.patch)
> - 1 counted trial reported no token usage; token medians omit them. [A5](./greets-in-french-716bd9/fake-fake-70e87d/1/trajectory.jsonl)
> - 1 counted trial reported no token usage; token medians omit them. [A6](./greets-in-the-house-style-764206/fake-fake-70e87d/1/trajectory.jsonl)
> - 1 counted trial reported no token usage; token medians omit them. [A7](./side-head-e00670/fake-fake-70e87d/1/trajectory.jsonl)
> - 1 counted trial reported no token usage; token medians omit them. [A8](./writes-greet-js-b165c7/fake-fake-70e87d/1/diff.patch)

## Summary

| Evaluation | Shape / environments | Primary result | Effort |
| --- | --- | --- | --- |
| [billing](#billing) | task; 1 coding harness, 1 trial | mean 0% · 0/1 trial at 100% · allPass() | not reported |
| [buttons](#buttons) | task; 3 prompts, 1 coding harness, 3 trials | mean 100% · 3/3 trials at 100% · allPass() | not reported |
| [greets-in-french](#greets-in-french) | task; 1 coding harness, 1 trial | mean 0% · 0/1 trial at 100% · allPass() | not reported |
| [greets-in-the-house-style](#greets-in-the-house-style) | task; 1 coding harness, 1 trial | mean 0% · 0/1 trial at 100% · allPass() | not reported |
| [side-head](#side-head) | task; 1 coding harness, 1 trial | mean 0% · 0/1 trial at 100% · allPass() | not reported |
| [writes-greet-js](#writes-greet-js) | task; 1 coding harness, 1 trial | mean 100% · 1/1 trial at 100% · allPass() | not reported |

## billing

`evals/billing.eval.ts`. Task. 1 coding harness, 1 trial.

**mean 0% · 0/1 trial at 100%** · allPass()

Below target. 1 counted trial, 1 coding harness.

### Failures and caveats

| Kind | Label | At | Count | Trials |
| --- | --- | --- | --- | --- |
| error | score 0.00 below 1: succeeded:amount in minor units scored 0.00 | n/a | 1 of 1 | [A1](./billing-0c95c7/fake-with-doc-fake-ff0b8e/1/trajectory.jsonl) |

## buttons

`evals/buttons.eval.ts`. Task. 3 prompts, 1 coding harness, 3 trials.

**mean 100% · 3/3 trials at 100%** · allPass()

On target. 3 counted trials over 3 cases, 1 coding harness.

## greets-in-french

`evals/greets-in-french.eval.ts`. Task. 1 coding harness, 1 trial.

**mean 0% · 0/1 trial at 100%** · allPass()

Below target. 1 counted trial, 1 coding harness.

### Failures and caveats

| Kind | Label | At | Count | Trials |
| --- | --- | --- | --- | --- |
| error | score 0.00 below 1: succeeded:french greeting (required) scored 0.00; succeeded:informal greeting scored 0.00 | n/a | 1 of 1 | [A5](./greets-in-french-716bd9/fake-fake-70e87d/1/trajectory.jsonl) |

## greets-in-the-house-style

`evals/greets-in-the-house-style.eval.ts`. Task. 1 coding harness, 1 trial.

**mean 0% · 0/1 trial at 100%** · allPass()

Below target. 1 counted trial, 1 coding harness.

### Failures and caveats

| Kind | Label | At | Count | Trials |
| --- | --- | --- | --- | --- |
| error | score 0.00 below 1: succeeded:house greeting (required) scored 0.00; succeeded:sign-off errored: the task ran no c.exec labeled or running "sign-off" (it ran "house greeting") | n/a | 1 of 1 | [A6](./greets-in-the-house-style-764206/fake-fake-70e87d/1/trajectory.jsonl) |

## side-head

`evals/side-head.eval.ts`. Task. 1 coding harness, 1 trial.

**mean 0% · 0/1 trial at 100%** · allPass()

Below target. 1 counted trial, 1 coding harness.

### Failures and caveats

| Kind | Label | At | Count | Trials |
| --- | --- | --- | --- | --- |
| error | score 0.00 below 1: succeeded:spanish greeting scored 0.00 | n/a | 1 of 1 | [A7](./side-head-e00670/fake-fake-70e87d/1/trajectory.jsonl) |

## writes-greet-js

`evals/writes-greet-js.eval.ts`. Task. 1 coding harness, 1 trial.

**mean 100% · 1/1 trial at 100%** · allPass()

On target. 1 counted trial, 1 coding harness.

## State

| Field | Value |
| --- | --- |
| Executed at | aea9fcfcfe90 on main, clean (the commit that adds this record is later) |
| Lockfiles | none found |
| Images | none (fake sandbox) |
| Agents | fake |
| Environments | with-doc 26d7ac38e3f5 |
| Judge | none by default · threshold 0.8 · version 1f259248a52c |
| Packages | jiti 2.7.0 · @reeval/harness-antigravity 0.1.17 · @reeval/harness-opencode 0.2.16 · @reeval/harness-goose 0.1.17 · @reeval/harness-pi 0.2.10 · @reeval/harness-cursor-sdk 0.1.9 · @ai-sdk/harness-claud… |
| reeval | 0.31.0 · node 26.13.0 · typescript evals · linux/x64 |
| Runner | local · cursor-agent |
| Artifacts | evidence |
| Record | [20261202T171231Z_aea9fcf_cursor-agent_skq2.json](../20261202T171231Z_aea9fcf_cursor-agent_skq2.json) |

## Trial index

| ID | Eval | Coding harness | Environment / Case | Outcome | Tokens | Agent time | Tools | Diff | Evidence |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| <a id="trial-billing-fake-with-doc-fake-1-715bcfba"></a>A1 | billing | fake | with-doc | fail | not reported | 1ms | 0 | 1 files, +1 / -0 | [trajectory](./billing-0c95c7/fake-with-doc-fake-ff0b8e/1/trajectory.jsonl), [diff](./billing-0c95c7/fake-with-doc-fake-ff0b8e/1/diff.patch) |
| <a id="trial-buttons-reset-fake-fake-1-79b4258d"></a>A2 | buttons | fake | - / reset | pass | not reported | 2ms | 0 | 1 files, +1 / -0 | [diff](./buttons-reset-79947d/fake-fake-70e87d/1/diff.patch) |
| <a id="trial-buttons-double-fake-fake-1-58579e4c"></a>A3 | buttons | fake | - / double | pass | not reported | 5ms | 0 | 1 files, +1 / -0 | [diff](./buttons-double-03e95a/fake-fake-70e87d/1/diff.patch) |
| <a id="trial-buttons-clear-fake-fake-1-9076d506"></a>A4 | buttons | fake | - / clear | pass | not reported | 4ms | 0 | 1 files, +1 / -0 | [diff](./buttons-clear-52e7ab/fake-fake-70e87d/1/diff.patch) |
| <a id="trial-greets-in-french-fake-fake-1-d9d28134"></a>A5 | greets-in-french | fake | - | fail | not reported | 1ms | 0 | 1 files, +1 / -0 | [trajectory](./greets-in-french-716bd9/fake-fake-70e87d/1/trajectory.jsonl), [diff](./greets-in-french-716bd9/fake-fake-70e87d/1/diff.patch) |
| <a id="trial-greets-in-the-house-style-fake-fake-1-33d05863"></a>A6 | greets-in-the-house-style | fake | - | fail | not reported | 1ms | 0 | 1 files, +1 / -0 | [trajectory](./greets-in-the-house-style-764206/fake-fake-70e87d/1/trajectory.jsonl), [diff](./greets-in-the-house-style-764206/fake-fake-70e87d/1/diff.patch) |
| <a id="trial-side-head-fake-fake-1-a4efb235"></a>A7 | side-head | fake | - | fail | not reported | 1ms | 0 | 1 files, +1 / -0 | [trajectory](./side-head-e00670/fake-fake-70e87d/1/trajectory.jsonl), [diff](./side-head-e00670/fake-fake-70e87d/1/diff.patch) |
| <a id="trial-writes-greet-js-fake-fake-1-8228ec94"></a>A8 | writes-greet-js | fake | - | pass | not reported | 3ms | 0 | 1 files, +1 / -0 | [diff](./writes-greet-js-b165c7/fake-fake-70e87d/1/diff.patch) |
