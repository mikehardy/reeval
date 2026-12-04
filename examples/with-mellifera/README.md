# with-mellifera

**Shows:** pi on OpenRouter through a `mellifera()` pool grant. One eval asks for the model name
with no judge; a deterministic check only requires a non-empty reply. With a Mellifera key, plain
`reeval doctor --online` probes `linux-self-hosted`. The unlock suites are `macos-self-hosted`
(simulators) and `linux-nested-virt-self-hosted` (emulators); `linux-self-hosted` is plain Linux.
Those strings are Mellifera's pool kind labels.

**Needs:** nothing for the fake agent; in this repo, run `pnpm install && pnpm build` at the root
first. A live run needs `MELLIFERA_API_KEY` and `OPENROUTER_API_KEY` in `.env.local`, and `ssh`,
`ssh-keygen`, and `rsync` on the host.

**Run:**

```bash
pnpm eval
pnpm reeval doctor --online
pnpm reeval run --suite macos-self-hosted --record &
pnpm reeval run --suite linux-nested-virt-self-hosted --record &
wait
```

**Real or fake agent:** `pnpm eval` runs a fake agent with no keys or Docker. With
`MELLIFERA_API_KEY` set, the same config uses pi on OpenRouter and `mellifera()`.

**Copying it out of the repo:** import `mellifera` from `reeval/internal/mellifera` (private
subpath). Point the project at a built `reeval` from this repo, or wait until the package
publishes that export.

**What to look at:** the plan names `mellifera` (and the suite, named for its pool kind); the
record's `served_model` is the OpenRouter id; `resources.machine.size` holds that kind string.

| File | What it is |
|---|---|
| [`with-mellifera.eval.ts`](./with-mellifera.eval.ts) | The eval: one prompt, no judge |
| [`reeval.config.ts`](./reeval.config.ts) | Fake agent by default; Mellifera + pi when the key is set |
