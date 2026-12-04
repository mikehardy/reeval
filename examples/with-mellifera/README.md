# with-mellifera

**Shows:** pi on OpenRouter through `mellifera()` pool grants. One demo eval asks for the model
name with no judge; deterministic checks only require a non-empty reply. Three kind suites each
run six trials (`--concurrency 6`). Separate `heartbeat-*` suites sleep 240s before the same
prompt so grant renewals can be checked.

**Needs:** nothing for the fake agent; in this repo, run `pnpm install && pnpm build` at the root
first. Live Mellifera suites need an `mlf1` `MELLIFERA_API_KEY` and `OPENROUTER_API_KEY` in
`.env.local` (no hosts or key bytes in the repo). A raw bearer still needs `MELLIFERA_BASE_URL`;
`MELLIFERA_KNOWN_HOSTS` and `MELLIFERA_REQUESTER_KEY` override the host-cache defaults when set.

**Run:**

```bash
pnpm eval
pnpm reeval run --concurrency 6 --suite macos-self-hosted --record
pnpm reeval run --concurrency 6 --suite linux-self-hosted --record
pnpm reeval run --concurrency 6 --suite linux-nested-virt-self-hosted --record
```

**Real or fake agent:** `pnpm eval` runs a fake agent with no keys or Docker. The Mellifera
suites appear once `MELLIFERA_API_KEY` is set; each kind is its own suite so three
concurrent demo runs are three commands. Heartbeat is `pnpm reeval run --suite heartbeat-<kind>
--record` (one trial, 240s setup sleep).

**Copying it out of the repo:** import `mellifera` from `reeval/internal/mellifera` (private
subpath). Point the project at a built `reeval` from this repo, or wait until the package
publishes that export.

**What to look at:** the plan under a kind suite names `mellifera` and that kind; the record's
`served_model` is the OpenRouter id; heartbeat debug logs show renew lines while the grant stays
`holder-release`.

| File | What it is |
|---|---|
| [`with-mellifera.eval.ts`](./with-mellifera.eval.ts) | The eval: one prompt, no judge, tags for demo and heartbeat |
| [`reeval.config.ts`](./reeval.config.ts) | Fake agent by default; kind and heartbeat suites when the key is set |
