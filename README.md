```
                                    ██
 ▄▄ ▄▄▄  ▄▄▄▄   ▄▄▄▄  ▄▄  ▄▄  ▄▄▄▄  ██
 ███▀▀▀ ██▄▄██ ██▄▄██ ██  ██  ▄▄▄██ ██
 ██     ██   ▄ ██   ▄  ████  ██  ██ ██
 ██      ▀▀▀▀   ▀▀▀▀    ▀▀    ▀▀▀▀▀ ▀▀

 Evaluation harness for SDKs, CLIs, MCP servers, skills, and docs.

 # Get started using the `/setup` skill:
 npx skills add reeval-ai/reeval --skill setup

 # Or install manually:
 npm i -D reeval && npx reeval init
```

> [!IMPORTANT]
> **Work in Progress**: reeval is under active development. Expect breaking changes between minor version releases.

<p align="center">
  <a href="https://www.npmjs.com/package/reeval"><img src="https://img.shields.io/npm/v/reeval.svg?style=flat-square" alt="npm version"></a>
  <a href="/LICENSE"><img src="https://img.shields.io/npm/l/reeval.svg?style=flat-square" alt="License"></a>
  <a href="https://docs.reeval.ai/~docs-refresh/overview"><img src="https://img.shields.io/badge/docs-docs.reeval.ai-63D0BD?style=flat-square" alt="Docs"></a>
  <a href="https://x.com/reeval_ai"><img src="https://img.shields.io/badge/follow-%40reeval__ai-000000?style=flat-square&amp;logo=x&amp;logoColor=white" alt="Follow on X"></a>
</p>

AI agents are now first-class users of your software. They read your docs, call your APIs, and use your SDKs, CLIs, MCP servers, and skills. When an agent fails with your product, your users feel it. Deterministic tests check that your software behaves as expected, not that an agent reliably completes a task.

**reeval** is an open-source TypeScript evaluation harness. It gives a real coding agent a task in a fresh sandbox, then grades the final state with deterministic graders and, where code can't decide, a model grader. Run the same task with and without a skill, doc, or MCP server, and reeval reports the change's lift in pass rate: whether it helped, made it worse, or made no difference.

Each task is a `*.eval.ts` file in `evals/`, next to the tool it tests. Each run writes a JSON record, and recorded runs commit to Git, so `reeval diff` can compare a pull request's run against the last recorded one and fail the job when a task regresses.

## What you can find out

- **[Whether a skill helps](https://docs.reeval.ai/~docs-refresh/recipes/measure-a-skill):** Run one task with and without the skill, and read the statistical lift.
- **[Whether docs help](https://docs.reeval.ai/~docs-refresh/recipes/measure-your-docs):** Run one task with and without the docs, and read the effect.
- **[Whether an MCP server helps](https://docs.reeval.ai/~docs-refresh/recipes/measure-mcp-servers):** Check that agents call the server's tools, and whether answers improve.
- **[Whether agents can use an SDK or CLI](https://docs.reeval.ai/~docs-refresh/recipes/test-an-sdk):** Ask the agent to build with it, then run a hidden check.
- **[Whether agents pick your product](https://docs.reeval.ai/~docs-refresh/recipes/test-recommendations):** Prompt for a final state without naming a tool, and judge what the agent picks.
- **[Regressions before release](https://docs.reeval.ai/~docs-refresh/recipes/gate-pull-requests):** Fail a pull request when this run regresses against a past run.

## Features

- **[Real agents](https://docs.reeval.ai/~docs-refresh/configuration/agents):** An agent is an agent harness plus a model. The agent harness runs its own CLI with its own tools, skills and rules: Cursor, Claude Code, Codex, Antigravity, OpenCode, Goose, pi, fx or Grok Build. Each trial starts in a fresh [sandbox](https://docs.reeval.ai/~docs-refresh/configuration/sandboxes): Docker by default, or Podman, a macOS VM with Tart, Boat, Daytona or Vercel Sandbox.
- **[Environments](https://docs.reeval.ai/~docs-refresh/configuration/environments):** `defineEnvironment()` sets what the agent starts with: files or a git repository at a pinned ref, setup commands, skills, MCP servers and rules. `.extend()` derives a variant from a baseline, so the two differ by one change.
- **[Graders](https://docs.reeval.ai/~docs-refresh/evaluations/grading/graders):** A grader scores a trial's final state or trajectory. Deterministic graders such as `hasFile`, `succeeded`, `wrote`, `usedSkill` and `calledMcp` check files, commands and tool calls first, and `tokens`, `cost` and `withinLimits` cap what a trial spends. A [model grader](https://docs.reeval.ai/~docs-refresh/evaluations/grading/graders#grade-with-a-model), `judge()`, scores only what code can't decide. By default it reads the agent's last turn.
- **[Trials and gates](https://docs.reeval.ai/~docs-refresh/evaluations/runs/gates):** `trials` runs each cell several times. A `gate` decides when a task fails: `allPass()` needs every trial to pass, `anyPass()` one, `passRate(rate)` a share, and `minLift()` a variant's lift over the baseline. Without a gate, a task only reports.
- **[Compare](https://docs.reeval.ai/~docs-refresh/results/compare/lift):** `compare: { baseline, variants }` runs the same task on the baseline and on each variant. The statistical lift reads `helped` when a variant's pass rate is above the baseline's, `made it worse` when below, and `same` when equal. The 95% interval says whether the difference holds.
- **[Secrets](https://docs.reeval.ai/~docs-refresh/configuration/environments/secrets):** Pass a key with `secret.fromEnv()` and the `hosts` it goes to. With `hosts`, the sandbox holds only a placeholder, and the egress gateway swaps in the real key on requests to those hosts. Without them, the sandbox gets the real value.
- **[Record runs in Git](https://docs.reeval.ai/~docs-refresh/evaluations/runs/recording):** `reeval record` copies a run into the `.history` folder, to commit with the code. `reeval query` runs SQL over recorded runs, `reeval studio` opens the results viewer with each trajectory, diff and grade, and `reeval regrade` grades recorded trials again with today's graders.

## Install

To have your coding agent write the first task, paste this into your session, or point it at the [setup skill](skills/setup/SKILL.md). The [Quickstart](https://docs.reeval.ai/~docs-refresh/getting-started/quickstart) lists every requirement and explains each step.

```text
Add a reeval evaluation suite to this repository:
1. Run `npx reeval init --agent <agent>` with the agent this project uses: cursor, claude-code, antigravity, opencode, goose, pi, codex, fx, or grok-build.
2. Create an environment in `evals/environments.ts` pointing to our starter app or minimal fixture.
3. Write one task in `evals/` that tests a core user workflow end to end using our SDK/CLI/API, with a deterministic grader (`succeeded(...)`) and a binary `judge(...)` check.
4. Run `npx reeval run` and summarize the pass rates and any failure patterns.
```

Or add reeval to your project yourself:

```bash
npm i -D reeval
```

reeval runs on Node.js 22.16 or later. Real runs also need a sandbox runtime (Docker or Podman) and API keys for the agents. `npx reeval doctor` checks both and names the fix for anything missing.

## Quickstart

Initialize a suite in your repo, run your first trials, and inspect the results in the results viewer:

```bash
npx reeval init --agent claude-code
npx reeval run
npx reeval studio
```

`init` writes `evals/greet.eval.ts`. The agent gets one task in a fresh sandbox, two graders check the result, and the [environment](https://docs.reeval.ai/~docs-refresh/configuration/environments) sets the rules it starts with:

```ts title="evals/greet.eval.ts"
import { defineEval } from 'reeval'
import { hasFile, succeeded } from 'reeval/graders'
import { greeter } from './environments.ts'

const greetsAda = `node -e "import('./greet.js').then((m) =>
  process.exit(m.greet('Ada') === 'Hello, Ada!' ? 0 : 1))"`

export default defineEval({
  environment: greeter,
  graders: [hasFile('greet.js', /greet/), succeeded('greets Ada')],
  async task(c) {
    await c.send(
      'Create greet.js, an ES module exporting greet(name) that returns ' +
        '"Hello, <name>!". No dependencies.',
    )
    await c.exec(greetsAda, { label: 'greets Ada' })
  },
})
```

To check the plan without starting a sandbox or spending tokens, run `npx reeval run --dry-run`. For this task it prints:

```text
REEVAL v0.32.0  dry run

  ➜  Run:       …
  ➜  Agent:     claude-code:claude-sonnet-5 (effort: medium)
  ➜  Sandbox:   docker
  ➜  Scope:     1 eval file · 1 eval · 1 cell · 1 trial
  ➜  Est. Time: ~3m 00s (serial)

eval   agents  variants  trials  total  gate         notes
greet  1       —         1       1      report-only
  grader 1/2  has-file:greet.js · built-in · weight 1
  grader 2/2  succeeded:greets Ada · built-in · weight 1
images  1 sandbox image: 1 to build
  + docker · claude-code  to build: base, not built yet
cost  estimated $0.18–1.13 at models.dev list prices · no history, rough
```

Add the keys to `.env.local`, next to `reeval.config.ts`. The Google key is optional: it's for `reeval explain`, and a run without it still runs the task:

```bash title=".env.local"
ANTHROPIC_API_KEY=replace-with-anthropic-key
GOOGLE_GENERATIVE_AI_API_KEY=replace-with-google-key
```

Build the image the harness runs in, then check Node, Docker, the image, and the keys:

```bash
npx reeval image build
npx reeval doctor
```

## Examples

The [Quickstart](https://docs.reeval.ai/~docs-refresh/getting-started/quickstart) has you create an unstyled page, then runs it with and without Anthropic's `brand-guidelines` skill. The baseline, `page`, has no skill. The variant, `brand-guidelines`, adds the one from `anthropics/skills`. Both arms get the same prompt and graders, four trials each.

```ts title="evals/environments.ts"
import { defineEnvironment } from 'reeval'

export const page = defineEnvironment('page', ({ directory }) => ({
  files: directory('./project'),
}))

export const withSkill = page.extend('brand-guidelines', ({ skill }) => ({
  skills: [
    skill.git('github:anthropics/skills', {
      ref: 'dbd4588f9e1033efb41dad4bef2f7947c8993d44',
      path: 'skills',
      only: ['brand-guidelines'],
    }),
  ],
}))
```

```ts title="evals/brand.eval.ts"
import { defineEval } from 'reeval'
import { hasFile } from 'reeval/graders'
import { page, withSkill } from './environments.ts'

export default defineEval({
  compare: { baseline: page, variants: [withSkill] },
  trials: 4,
  graders: [
    hasFile('index.html', /href="styles\.css"/, {
      name: 'links-styles-css',
    }),
    hasFile('styles.css', /#d97757/i, { name: 'brand-orange' }),
    hasFile('styles.css', /Poppins[\s\S]*Lora|Lora[\s\S]*Poppins/, {
      name: 'brand-fonts',
    }),
  ],
  task: async (c) => {
    await c.send(
      "Give index.html Anthropic's look: write styles.css with Anthropic's " +
        'brand colors and fonts, and link it from index.html.',
    )
  },
})
```

Run it with `npx reeval run brand`. The variant reads `helped` when its pass rate is above the baseline's and `made it worse` when below. The 95% interval says whether that difference holds. If zero is inside it, or the sample is small, the variant also gets a `too-few-trials` remark ([statistics](https://docs.reeval.ai/~docs-refresh/reference/statistics)).

Explore [`examples/`](examples) for 81 `with-*` projects. Most run on a fake agent with no keys or Docker.

## Run in CI

| Command                               | Use it for                                                                                                                                  |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `reeval run --suite pr`               | A run sized for a pull request. In the config `init` writes, that is one trial per cell, no variants, and a budget of 20 trials. In CI, `defaultSuite` picks it. |
| `reeval diff --fail-on-regression`   | Diff a run against its nearest recorded ancestor, and exit 1 when a task regressed.                                                        |
| `reeval show --md`                    | One run's results as Markdown, for a job summary or a PR comment.                                                                           |
| `reeval query`                        | Read-only SQL over every run, or built-in views such as `lift`, `effort`, and `failing_trials`.                                            |
| `reeval studio`                       | The results viewer: runs, trajectories, diffs, and grades in the browser.                                                                   |

## Documentation

Read the [docs](https://docs.reeval.ai/~docs-refresh/overview) to learn more about writing tasks and graders, choosing agents, environments, and sandboxes, running in CI, and reading results and trajectories.

## License

[Apache-2.0](LICENSE). Copyright 2026 Invertase Limited. The npm package ships third-party licenses and attributions in `THIRD_PARTY_NOTICES.md`. Questions about licensing: [oss@invertase.io](mailto:oss@invertase.io).
