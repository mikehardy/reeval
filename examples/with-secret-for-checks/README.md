# with-secret-for-checks

**Shows:** a secret only the task's commands get. The environment sets `E2E_TOKEN` with
`secret.fromEnv('E2E_TOKEN', { to: 'graders', optional: true })`: `c.exec` and setup steps get it,
the agent's own environment never does, and without `E2E_TOKEN` on the host the eval runs with the
variable left out. A process a setup step leaves running keeps it while the agent works; broker it
with `hosts` instead when one needs it. The agent saves its environment to `env.txt`; a required
`agent-env` grader checks the token isn't in it (a missing `env.txt` fails it too), an `observed`
grader that the task's `c.exec` got it, and `gate: allPass()` fails the run on either miss.

**Needs:** Docker, even for the fake agent; in this repo, run `pnpm install && pnpm build` at the
root first. `E2E_TOKEN` is optional. A real agent also needs its key in `.env.local`
(`ANTHROPIC_API_KEY` for Claude Code) and `pnpm reeval image build --suite claude-code` once.

**Run:**

```bash
E2E_TOKEN=test-token pnpm eval
```

**Real or fake agent:** `pnpm eval` runs a fake agent, with no keys. It runs the prompt's command in
the sandbox, as an agent would, so the graders have its `env.txt` to read. `pnpm eval --suite
claude-code` runs the same eval on Claude Code, and `--suite <name>` on any other agent in
[`examples/agents.ts`](../agents.ts).

**Copying it out of the repo:** `reeval.config.ts` imports `../agents.ts`. Copy
[`agents.ts`](../agents.ts) into the example and import it from `./agents.ts`, or inline the
one agent suite you need.

**What to look at:** with the token set, the plan says where it goes:

```text
…
  ⚠  Warning: E2E_TOKEN reaches the graders (c.exec, setup steps) as its real value. It's never in the agent's own environment, but a process a setup step leaves running holds it while the agent works. To give the graders only a placeholder, add the hosts it's sent to, e.g. secret.fromEnv('E2E_TOKEN', { hosts: ['api.example.com'] }).
…
with-secret-for-checks.eval.ts
  ✓ with-secret-for-checks  mean 100% · 1/1 trial at 100%  allPass()
```

Change `to: 'graders'` to `to: 'agent'` and `pnpm eval` fails the run, exiting 1:

```text
with-secret-for-checks.eval.ts
  ✗ with-secret-for-checks  mean 0% · 0/1 trial at 100%  allPass()
    #1  0%  agent-env 0% (required)
    …
    Observed:
      task-has-token  true 1
```

| File | What it is |
|---|---|
| [`with-secret-for-checks.eval.ts`](./with-secret-for-checks.eval.ts) | The eval: the graders-only token, one prompt, two graders and an `allPass()` gate |
| [`reeval.config.ts`](./reeval.config.ts) | The scripted fake agent in Docker, and the real agent suites from `../agents.ts` |

Secrets, `to` and `optional` are in the [Pass secrets](../../docs/configuration/environments/secrets.mdx)
guide.
