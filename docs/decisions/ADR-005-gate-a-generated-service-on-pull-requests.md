# ADR-005: Pull requests run the central gate on a freshly generated service

- **Status:** Accepted
- **Date:** 2026-12-18

## Context
The required `central-quality` job ran the central gate on `template/` directly (`application-path: template`). No CI job installed, built, tested or started a service produced by `generate.mjs`. So a defect that appears only after generation, such as a file the generator filters out or something tied to the template's package name, would pass (#18). The central workflow already has a `generate-template` input. It runs `generate.mjs` from the checked-out commit and gates the result, with contracts compared against the template at the PR base.

## Options
- **Switch the existing required job to `generate-template: true`.** Every PR gates a generated service: install from the lockfile, build, lint, tests with PostgreSQL and RabbitMQ, coverage, contracts, licenses and Trivy. The check name and CI time stay the same. `template/` itself is no longer gated on PRs. It differs from the generated service only in the package name and author, plus the output the generator drops, and the image publisher still gates `template/` directly on every push to `main`.
- **Call the central workflow twice, once per mode, from `quality.yml`.** This doesn't work. Both calls fall into one concurrency group (`typescript-quality-<workflow>-<PR>`, with `cancel-in-progress`) and upload artifacts with the same names in one run.
- **A second workflow file calling the central gate in generate mode.** It avoids the collisions, but doubles the central CI time and adds a required check, for little beyond the first option.
- **Our own job that generates, installs and builds.** This duplicates the central toolchain and its pinning.

## Decision
Switch `central-quality` to `generate-template: true`. Queue separation between two services is checked separately in `generate.test.mjs`. It generates two services and loads each one's own `src/config.ts` and `queueNames`, and requires different identities and queue names.

## Consequences
- The required check `central-quality / typescript-quality` keeps its name, so branch protection is unchanged.
- PRs gate the service named `quality-check`, owned by the repository owner. A defect that shows only with `template/` as the root, rather than in a generated copy, would show up on `main` in the publisher's gate, not on the PR.
- Only this repository's `quality.yml` changes. Generated services keep calling the central gate on themselves.
