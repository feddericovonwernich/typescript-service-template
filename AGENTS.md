# Agent guide

This repository is a public GitHub template that generates standalone TypeScript microservices. `generate.mjs` copies `template/` into a new service; `template/` is also the service the template's own CI builds and publishes. Do not add business-specific behavior to the template. People start at [README.md](README.md).

Read this file first, then only what your task needs from the table below.

## Rules for every change

- Anything under `template/` ships into every generated service and is guarded there: follow [template/AGENTS.md](template/AGENTS.md) and its [deterministic-guards](template/.agent/skills/deterministic-guards/SKILL.md) skill. Never weaken or bypass a guard.
- Workflows exist twice: `.github/workflows/` (this repository) and `template/.github/workflows/` (generated services). Change both together; `generate.test.mjs` refuses copies whose pinned actions differ.
- Decisions a reviewer could make differently get a record in [docs/decisions/](docs/decisions/README.md).
- Commits, pushes, PRs and merges each need the owner's authorization.

## What to read for your task

| Task | Read first |
|---|---|
| Changing the generator | `generate.mjs`, `generate.test.mjs` |
| Changing service code, tests or docs | [template/AGENTS.md](template/AGENTS.md) |
| Changing a guard | [the guard skill](template/.agent/skills/deterministic-guards/SKILL.md) and [the guard history](template/guards/HISTORY.md) |
| Changing CI, the hook or quality policy | [service-workflows](https://github.com/fvw-development-center/service-workflows) owns PR quality, pre-commit and mutation policy; mutation is manual and separate from the PR gate |
| Checking what is verified, or planning work | [scope and acceptance](docs/ACCEPTANCE.md) and the open issues; plans and status go in issues, not docs |
| Rust interoperability | [the messaging contract](docs/MESSAGING-CONTRACT.md) and `interop/` |

## Before you finish

- `node --test generate.test.mjs` checks generation. In `template/`, after `pnpm install --frozen-lockfile --ignore-scripts`, `python3 guards/run.py` runs the guards, their checks and the service tests (Docker is required).
- Pull requests run the `generator` and `guards` jobs and the central quality gate; pushes to `main` run `generator` and `guards` again, and the image publisher runs the central gate. Record only checks actually run and any verification limitations.
