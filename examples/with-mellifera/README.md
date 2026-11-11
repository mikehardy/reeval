# with-mellifera

**Shows:** pi on OpenRouter through `mellifera()` pool grants. One demo eval asks for the model
name with no judge; deterministic checks only require a non-empty reply. Three kind profiles each
run six trials (`--concurrency 6`). Separate `heartbeat-*` profiles sleep 240s before the same
prompt so grant renewals can be checked.

**Needs:** nothing for the fake agent; in this repo, run `pnpm install && pnpm build` at the root
first. Live Mellifera profiles need an `mlf1` `MELLIFERA_API_KEY` and `OPENROUTER_API_KEY` in
`.env.local` (no hosts or key bytes in the repo). A raw bearer still needs `MELLIFERA_BASE_URL`;
`MELLIFERA_KNOWN_HOSTS` and `MELLIFERA_REQUESTER_KEY` override the host-cache defaults when set.

**Run:**

```bash
pnpm eval
pnpm reeval run --concurrency 6 --profile macos-self-hosted --record
pnpm reeval run --concurrency 6 --profile linux-self-hosted --record
pnpm reeval run --concurrency 6 --profile linux-nested-virt-self-hosted --record
```

**Real or fake agent:** `pnpm eval` runs a fake agent with no keys or Docker. The Mellifera
profiles appear once `MELLIFERA_API_KEY` is set; each kind is its own profile so three
concurrent demo runs are three commands. Heartbeat is `pnpm reeval run --profile heartbeat-<kind>
--record` (one trial, 240s setup sleep).

**Copying it out of the repo:** `reeval.config.ts` imports `../profiles.ts`. Copy
[`profiles.ts`](../profiles.ts) into the example and import it from `./profiles.ts`, or inline the
one profile you need.

**What to look at:** the plan under a kind profile names `mellifera` and that kind; the record's
`served_model` is the OpenRouter id; heartbeat debug logs show renew lines while the grant stays
`holder-release`.

| File | What it is |
|---|---|
| [`with-mellifera.eval.ts`](./with-mellifera.eval.ts) | The eval: one prompt, no judge, tags for demo and heartbeat |
| [`reeval.config.ts`](./reeval.config.ts) | Fake agent, kind and heartbeat profiles, shared agents from `../profiles.ts` |
