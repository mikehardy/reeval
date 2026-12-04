# with-mellifera

**Shows:** pi on OpenRouter through a `mellifera()` pool grant. One eval asks for the model name
with no judge; a deterministic check only requires a non-empty reply. With a Mellifera key, the
top-level sandbox is `linux-self-hosted` (so plain `reeval doctor --online` probes it), and the
`linux-self-hosted` and `macos-self-hosted` suites each run one trial.

**Needs:** nothing for the fake agent; in this repo, run `pnpm install && pnpm build` at the root
first. A live run needs an `mlf1` service `MELLIFERA_API_KEY` plus `OPENROUTER_API_KEY` in
`.env.local`, and `ssh` plus `ssh-keygen` on the host. A raw bearer still needs
`MELLIFERA_BASE_URL`; `MELLIFERA_KNOWN_HOSTS` and `MELLIFERA_REQUESTER_KEY` override the host-cache
defaults under reeval's cache directory (`~/Library/Caches/reeval/mellifera/` on macOS,
`~/.cache/reeval/mellifera/` on Linux, or `$XDG_CACHE_HOME/reeval/mellifera/`) when set. Minted
service keys default to a concurrent grant cap of 32; the example sets `maxConcurrent: 32` so
trials past the cap wait for a free grant.

**Run:**

```bash
pnpm eval
pnpm reeval doctor --online
pnpm reeval run --suite linux-self-hosted --record
pnpm reeval run --suite macos-self-hosted --record   # optional
```

**Real or fake agent:** `pnpm eval` runs a fake agent with no keys or Docker. With
`MELLIFERA_API_KEY` set, the same config uses pi on OpenRouter and `mellifera()`; pick a suite with
`--suite` or leave it unset for `linux-self-hosted`.

**Copying it out of the repo:** import `mellifera` from `reeval/internal/mellifera` (private
subpath). Point the project at a built `reeval` from this repo, or wait until the package
publishes that export.

**What to look at:** the plan names `mellifera` (and the suite, named for its pool kind); the
record's `served_model` is the OpenRouter id; `resources.machine.size` holds that kind string.

| File | What it is |
|---|---|
| [`with-mellifera.eval.ts`](./with-mellifera.eval.ts) | The eval: one prompt, no judge |
| [`reeval.config.ts`](./reeval.config.ts) | Fake agent by default; Mellifera + pi when the key is set |
