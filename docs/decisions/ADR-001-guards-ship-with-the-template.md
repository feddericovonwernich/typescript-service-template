# ADR-001: The guards kit lives in template/guards/ and ships into every generated service

- **Status:** Accepted
- **Date:** 2026-12-18

## Context
Agents working on generated services need machine-enforced guardrails (file size, layout, documentation links, skills, generated files, guard history and configuration) from their first commit. The kit is Python (3.9+, standard library) and Git; the services are TypeScript.

## Options
- **Kit in `template/guards/` only.** Every generated service gets it; in this repository it guards `template/`. Checks specific to this repository (generator output, workflow copies) go in `generate.test.mjs`.
- **A second kit at the repository root as well.** Also guards the generator and root docs, at the cost of about 3,400 duplicated lines of kit code.

## Decision
Kit in `template/guards/` only. The kit runs Git relative to its own root, so it works both as a subfolder here and as the root of a generated service. All seven kit rules are kept, including `generated-files-current` with nothing configured yet, because generated services will need them as they grow.

## Consequences
- Generated services need Python 3.9+ locally and in CI (GitHub's `ubuntu-latest` provides it); the `guards` job in each `quality.yml` runs `guards/ci.sh`.
- `guards/` and the byte-copied `.dependency-cruiser.cjs` are in `.prettierignore`: the kit is Python with its own data formats, and reformatting the copy would break the drift check (ADR-002).
- Root documents and the generator are not guarded by the kit; `generate.test.mjs` checks generation and that both workflow copies pin the same actions.
