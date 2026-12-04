# with-judge-state

**Shows:** choosing what the judge sees. The agent adds `multiply(a, b)` and lists it in the
README, and the `judge` grader's `inputs` give the judge the diff of `src/` only (`diff`), the
README whole (`contents`) and the commands the agent ran (`trajectory: 'tools'`). Nothing else
reaches it.

**Needs:** nothing for the fake agent; in this repo, run `pnpm install && pnpm build` at the root
first. A real agent needs its key in `.env.local` (`ANTHROPIC_API_KEY` for Claude Code, which
also covers its judge), Docker, and `pnpm reeval image build --profile claude-code` once.

**Run:**

```bash
pnpm eval
```

**Real or fake agent:** `pnpm eval` runs a fake agent and a fake judge, with no keys or Docker. The
agent runs the tests, then copies the [`fake-agent/`](./fake-agent) fixture into the workspace to
mimic what an agent would produce, so the judge has a trajectory and a diff to see.
`pnpm eval --profile claude-code` runs the same eval on Claude Code, judged by
`anthropic/claude-sonnet-5`, and `--profile <name>` on any other agent in
[`examples/profiles.ts`](../profiles.ts).

**Copying it out of the repo:** `reeval.config.ts` imports `../profiles.ts`. Copy
[`profiles.ts`](../profiles.ts) into the example and import it from `./profiles.ts`, or inline the
one profile you need.

**What to look at:** the judge's grade in the run record, `.reeval/runs/<run>.json`. The README is
whole in `contents`, `diff`'s patterns leave it out of the diff, and `dropped` says so:

```text
"grader": "judge:Does README.md list every function src/math.js exports?",
"kind": "judge",
…
"judge": {
  "dropped": ["README.md: not in diff's patterns"],
  "calls": [{ "model": "fake", "answer": true, "probability": 0.9 }]
}
```

| File | What it is |
|---|---|
| [`with-judge-state.eval.ts`](./with-judge-state.eval.ts) | The eval: one prompt, two graders and a judge with its inputs |
| [`project/`](./project) | The package the agent starts from: `src/math.js`, its test and `README.md` |
| [`fake-agent/`](./fake-agent) | What the fake agent copies into the workspace |
| [`reeval.config.ts`](./reeval.config.ts) | The fake agent and judge, and the real agents from `../profiles.ts` |

Every input is in
[Judge agent work](../../docs/evaluations/grading/graders.mdx#grade-with-a-model).
