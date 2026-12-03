# Contributing to reeval

Thank you for contributing to `reeval`. This guide covers setting up the repository, running checks, and opening a pull request.

If you are looking for how to use `reeval`, see the [documentation](https://docs.reeval.ai/overview). To report a security issue, follow [SECURITY.md](SECURITY.md) instead of opening a public issue or PR.

## Prerequisites

- **Node.js** 22.16 or later
- **pnpm** 10 (see `packageManager` in `package.json`)
- **Docker** (optional; required only for Docker/sandbox tests and real-agent runs)

## Getting started

```bash
pnpm install
pnpm build
```

`pnpm build` compiles the workspace packages and bundles `packages/reeval` into `dist/`. Tests execute the built `dist/` output, so rebuild after changing files under `src/`.

## Repository layout

| Path | Description |
| --- | --- |
| `packages/reeval` | Published `reeval` package and CLI |
| `packages/agents` | Agent runner and trajectory driver (`@reeval/agents`) |
| `packages/sandbox-docker` | Docker sandbox adapter and egress gateway |
| `packages/harness-*` | Adapters for individual coding-agent CLIs |
| `packages/reeval-python` | Python SDK (`reeval-python`) |
| `docs/` | User documentation site (`docs.reeval.ai`) |
| `examples/` | Runnable example projects (`examples/README.md`) |

## Running tests

Prefer targeted test runs while iterating, then run the broader checks before opening a pull request:

```bash
# Single test file in packages/reeval (rebuild first if you changed src/)
pnpm build
cd packages/reeval && node --test --experimental-strip-types --no-warnings test/<file>.test.ts

# Plan snapshot tests
pnpm --filter reeval test:plan

# Feature fixture tests (fake sandbox, plus Docker when available)
pnpm --filter reeval test:features

# Docker-only tests (requires Docker and built sandbox images: `pnpm images`)
pnpm --filter reeval test:docker

# Full test suite across all packages
pnpm test
```

When adding a new feature or option, include the matching tests (a plan case under `packages/reeval/test/plan/` for planning/matrix changes, a refusal case under `packages/reeval/test/refusals/` for validation changes, or a fixture under `packages/reeval/test/features/` for trial behavior). See [`packages/reeval/test/features/README.md`](packages/reeval/test/features/README.md) for the fixture guidelines.

## Checks before opening a PR

Run these from the repository root:

```bash
pnpm format        # Format with Biome
pnpm lint          # Lint and check formatting with Biome
typos              # US English spelling check (_typos.toml); install separately: brew install typos-cli, cargo install typos-cli, or pipx install typos
pnpm typecheck     # TypeScript type checks
pnpm build         # Build all workspace packages
```

If your change affects user-visible CLI flags, options, or documentation:

```bash
pnpm docs:gen && pnpm docs:check
```

If your change affects persisted record or contract schemas:

```bash
pnpm --filter reeval schema:check
```

## Commit messages and PR titles

This repository uses [Conventional Commits](https://www.conventionalcommits.org/). CI validates every commit in a PR as well as the PR title (PRs are squash-merged using the PR title):

```text
type(scope): summary
```

- **Allowed types:** `feat`, `fix`, `refactor`, `perf`, `test`, `docs`, `build`, `ci`, `chore`, `revert`
- **Scope:** optional and short (for example, `cli`, `sandbox`, `judge`, `history`)
- **Summary:** imperative, lowercase, with no trailing period
- **Breaking changes:** add `!` after the type/scope (e.g. `feat!: ...`) or a `BREAKING CHANGE:` footer

## Pull requests

1. Branch from `main` and keep pull requests focused on one change.
2. Include tests covering bug fixes and new behavior.
3. Use US English in code, comments, tests, and user-facing strings.
4. Explain what changed, why, and how you verified it in the PR description.

For larger changes or new features, opening an issue first helps align on design before writing code.

## License and conduct

By contributing to `reeval`, you agree that your contributions will be licensed under the [Apache License 2.0](LICENSE).

All participation in this project is governed by the [Code of Conduct](CODE_OF_CONDUCT.md).
