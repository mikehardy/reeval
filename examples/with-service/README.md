# with-service

**Shows:** a service beside the sandbox. `defineService('payments', …)` builds a fake payments
API from [`payments/Dockerfile`](./payments/Dockerfile) and runs it in its own container, on a
network only the trial's sandbox joins. The eval lists it in `services`, the environment passes
its address to the sandbox as `PAYMENTS_URL: payments.url`, and the agent integrates it into
`checkout()`. The task then calls the agent's code and asks the service itself, at
`svc.hostUrl`, which charges it holds.

**Needs:** Docker, even for the fake agent; in this repo, run `pnpm install && pnpm build` at the
root first. A real agent also needs its key in `.env.local` (`ANTHROPIC_API_KEY` for Claude Code)
and `pnpm reeval image build --profile claude-code` once.

**Run:**

```bash
pnpm eval
```

**Real or fake agent:** `pnpm eval` runs a fake agent, with no keys. It checks the API is up, as an
agent would, then copies the [`fake-agent/`](./fake-agent) fixture into the workspace to mimic what
an agent would produce. `pnpm eval --profile claude-code` runs the same eval on Claude Code, and
`--profile <name>` on any other agent in [`examples/agents.ts`](../agents.ts).

**Copying it out of the repo:** `reeval.config.ts` imports `../agents.ts`. Copy
[`agents.ts`](../agents.ts) into the example and import it from `./agents.ts`, or inline the
one agent you need.

**What to look at:** the service has two addresses. `svc.url`
(`http://payments.reeval.internal:8080`) is where the sandbox reaches it, and `svc.hostUrl` is
where the task's own code on the host does. The service's log lands in the trial's folder as
`services/payments.log`, and its container and network go when the trial ends.

| File | What it is |
|---|---|
| [`with-service.eval.ts`](./with-service.eval.ts) | The service, the environment and the eval: one prompt, two graders |
| [`payments/`](./payments) | The fake payments API and its Dockerfile |
| [`project/`](./project) | The shop the agent starts from: a `checkout()` stub |
| [`fake-agent/`](./fake-agent) | What the fake agent writes into the workspace |
| [`reeval.config.ts`](./reeval.config.ts) | The scripted fake agent in Docker, and the real agents from `../agents.ts` |
