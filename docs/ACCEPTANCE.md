# Scope and acceptance

What the TypeScript template is for, what it must do, and the evidence that it does. Open work is tracked in [issues](https://github.com/fvw-development-center/typescript-service-template/issues), never here; this page links them.

**Goal:** a public GitHub template that generates standalone TypeScript microservices with the Rust template's behavioral, quality, security and delivery capabilities, interoperable with generated Rust services.

**Architecture:** one repository per bounded context. Generated services use hexagonal boundaries, PostgreSQL, RabbitMQ, HTTP, Protobuf and OpenTelemetry, and call the public `fvw-development-center/service-workflows` repository for quality, mutation and image publishing. The messaging design is in [the messaging contract](MESSAGING-CONTRACT.md); the service design is in [template/docs/DESIGN.md](../template/docs/DESIGN.md).

**Stack:** Node.js and pnpm at the versions pinned in `template/.nvmrc` and `packageManager` in `template/package.json`; TypeScript, Fastify, `pg`, `amqplib`, OpenTelemetry, Testcontainers, Vitest, StrykerJS, dependency-cruiser and Buf, pinned in `template/package.json` and its lockfile. The central gate supplies its own pinned analyzers (including Buf and oasdiff) from the service-workflows tools image.

## Constraints

- pnpm only, with frozen installs and lifecycle scripts disabled; runtime images do not ship npm.
- The same central gate runs in PR CI and the local pre-commit hook; mutation testing is manual and separate.
- Production line coverage strictly above 80% and mutation score at least 80%; missing evidence, empty test sets or analyzer errors fail closed.
- Licenses are checked against the approved allowlist; HIGH/CRITICAL vulnerabilities fail unless covered by an approved exception that has not expired.
- Changes to the shared messaging contract require review.

## Repository responsibilities

| Repository                    | Responsibility                                                                                                                                            |
| ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `typescript-service-template` | Generator, service skeleton, migrations, contracts, tests, guards, hook, caller workflows, agent guidance and user-facing design.                         |
| `service-workflows`           | TypeScript quality and mutation workflows, the pinned tools image, common security and evidence policy, image publishing. Rust entry points keep working. |
| `rust-service-template`       | The Rust side of the shared messaging contract, with tests and a migration path.                                                                          |

## Acceptance and evidence

"Every PR" means the check is required on `main` and ran green on the most recent merged pull request. Results recorded on a date were observed then and are not re-run automatically; [Evidence details](#evidence-details) lists them.

| Capability               | Acceptance                                                                                                                                                                                                                                                                                                            | Verified by                                                                                                                                |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| Generation               | A generated service installs from the committed lockfile, builds and passes its tests. Every tracked template file reaches it. Two differently named services do not collide in names or queue identities.                                                                                                            | Every PR: the central gate on a freshly generated service, and `generate.test.mjs`. [Details](#generation)                                 |
| Hexagonal/DDD boundaries | Forbidden dependencies and analyzer failures fail; compliant code passes.                                                                                                                                                                                                                                             | Every PR: the central gate and the `architecture-boundaries` guard, each with fixtures. [Details](#hexagonalddd-boundaries)                |
| HTTP and configuration   | Startup rejects absent or invalid settings without leaking secrets; liveness works; readiness reflects PostgreSQL and RabbitMQ.                                                                                                                                                                                       | Every PR: `test/unit/service.test.ts` and `test/service-journey.test.ts`.                                                                  |
| Persistence              | Migrations initialize a clean database; transactional writes commit and roll back.                                                                                                                                                                                                                                    | Every PR: `test/postgres-messaging.test.ts` (Testcontainers).                                                                              |
| Messaging                | The inbox deduplicates; domain and outbox writes share a transaction; confirms come before the sent state; failures retry, dead-letter and redrive without loss in the exercised cases.                                                                                                                               | Every PR: `test/rabbitmq-messaging.test.ts` and `test/postgres-messaging.test.ts` (Testcontainers).                                        |
| Cross-language           | Generated Rust and TypeScript services exchange real Protobuf messages through RabbitMQ in both directions.                                                                                                                                                                                                           | Recorded runs of `interop/run.sh` and `interop/legacy-migration/run.sh`; not run in CI. [Details](#cross-language)                         |
| API and schema contracts | Buf and oasdiff accept additive changes and reject incompatible ones against the trusted base.                                                                                                                                                                                                                        | Every PR: the central gate's comparison with the trusted base. [Details](#api-and-schema-contracts)                                        |
| Observability            | Traces and metrics reach an OTLP receiver; sensitive configuration is absent from logs.                                                                                                                                                                                                                               | Every PR: `test/unit/telemetry.test.ts`, `test/unit/service.test.ts` and `test/log-secrets.test.ts`. [Details](#observability)             |
| Test quality             | Testcontainers exercises PostgreSQL and RabbitMQ; line coverage strictly above 80%, with exactly 80% and missing coverage failing.                                                                                                                                                                                    | Every PR: the central gate's coverage and integration checks, `fake-contracts-verified`, and `contract-mutation`. [Details](#test-quality) |
| Mutation                 | The manual workflow fails below 80% and on missing evidence, and never runs for PRs or the hook.                                                                                                                                                                                                                      | Thresholds tested centrally; a recorded manual run. [Details](#mutation)                                                                   |
| Security and evidence    | Licenses and vulnerabilities are evaluated from full reports; exceptions need owner approval; evidence names the source revision.                                                                                                                                                                                     | Every PR: the central gate's license, Trivy and exception-review checks.                                                                   |
| Publishing               | Main and branch dispatches derive tags from trusted context, scan the image, generate an SPDX SBOM and keep digest and source evidence. A branch dispatch publishes only `branch-<slug>-<sha>` and never moves `main` or `sha-<sha>` ([ADR-007](decisions/ADR-007-branch-dispatch-publishes-only-its-branch-tag.md)). | Recorded publication runs; ARM64 on every PR and push to `main`. [Details](#publishing)                                                    |
| CI/local parity          | The hook and the PR workflow call the same central gate and fail on missing tools, reports or checks.                                                                                                                                                                                                                 | `template/.githooks/pre-commit` and `quality.yml` both call the central gate; the hook also runs the guards.                               |
| Guards                   | Known agent mistakes are refused mechanically, with a recorded reason for each rule.                                                                                                                                                                                                                                  | Every PR and push to `main`: the `guards` job; rules and reasons in [the guard history](../template/guards/HISTORY.md).                    |
| Agent guidance           | `AGENTS.md` routes each task to what to read, without unrelated documents.                                                                                                                                                                                                                                            | [AGENTS.md](../AGENTS.md), [template/AGENTS.md](../template/AGENTS.md) and the deterministic-guards skill. [Details](#agent-guidance)      |

Typical CI time on 2026-12-18: the central gate 4 to 7 minutes, `guards` under a minute, `generator` about 15 seconds.

## Evidence details

### Generation

- The central gate generates a service from the PR's commit, installs it from the lockfile, builds it, and runs its tests, which start it against PostgreSQL and RabbitMQ ([ADR-005](decisions/ADR-005-gate-a-generated-service-on-pull-requests.md)).
- On every PR and push to `main`, `generate.test.mjs` generates two services and checks: their package name and author; that their configuration derives distinct queue names; that every other tracked file is copied unchanged; and that links stay relative.

### Hexagonal/DDD boundaries

The central gate and the `architecture-boundaries` guard (`guards` job) both refuse type-only imports, infrastructure reached through local modules, and runtime cycles, with one fixture case each ([service-workflows#26](https://github.com/fvw-development-center/service-workflows/issues/26)).

### Cross-language

- `interop/run.sh` exchanged messages in both directions, including non-UTF-8 payloads. Recorded before 2026-12-07.
- `interop/legacy-migration/run.sh` verified migrating populated legacy Rust state on 2026-12-18 ([#16](https://github.com/fvw-development-center/typescript-service-template/issues/16), [ADR-008](decisions/ADR-008-migrate-legacy-rust-state-to-the-owning-service.md)):
  - It used real legacy queues, retries, dead letters and pending outbox rows.
  - Queued messages moved to their single owner with the same ID, type, bytes and retry count.
  - The current Rust template published the pending rows as new-topology events.
  - No message was lost.
- Neither runs in CI.

### API and schema contracts

- Every PR, the central gate compares that PR's Protobuf and OpenAPI with the trusted base.
- service-workflows' `tests/typescript-central-checks.py` shows additive Protobuf accepted, and breaking Protobuf and OpenAPI rejected. An additive OpenAPI change is not tested there.

### Observability

- `test/unit/telemetry.test.ts` checks OTLP export.
- `test/unit/service.test.ts` checks that configuration errors do not echo secrets.
- `test/log-secrets.test.ts` runs the built entry point (`node dist/main.js`) with credential-bearing database, RabbitMQ, management and OTLP URLs. It captures stdout and stderr through startup, readiness, an unknown route, shutdown and a database-authentication failure, and finds no credential.

### Test quality

- The central gate's coverage threshold applies over all tests. service-workflows' `tests/typescript-policy.py` shows exactly 80% and an empty report failing.
- The central integration check requires the container tests alone to cover every adapter file and over 80% of adapter lines ([service-workflows ADR-001](https://github.com/fvw-development-center/service-workflows/blob/main/docs/decisions/ADR-001-integration-evidence-is-adapter-coverage.md)). Locally they cover 91.8%. It also requires each container test to fail when Docker is missing ([service-workflows ADR-002](https://github.com/fvw-development-center/service-workflows/blob/main/docs/decisions/ADR-002-container-tests-must-fail-without-docker.md)).
- The SQL and management API answers the fakes assume come from `template/test/contracts/`, and container tests check them against real PostgreSQL and RabbitMQ (`fake-contracts-verified`, [ADR-010](decisions/ADR-010-fakes-take-their-assumptions-from-checked-contracts.md)).
- The `contract-mutation` job changes the contract values (Stryker's changes; not plain numbers) and requires a container test to fail for each one ([ADR-011](decisions/ADR-011-mutation-test-the-fake-contracts.md)).

### Mutation

- The thresholds are tested in service-workflows.
- Mutation runs the fast tests in `template/test/unit/` against every production file ([ADR-009](decisions/ADR-009-mutation-runs-the-fast-tests-only.md)).
- Manual CI run 50470194101 passed in 8 minutes: 851 of 982 mutants detected (86.66%).

### Publishing

- **`main`, 2026-12-07:** through the protected merge of #4, run 47756067253 passed the image smoke test with real PostgreSQL and RabbitMQ, the HIGH/CRITICAL Trivy gate and SPDX SBOM generation. It published `sha256:aad4213…` tagged `main` and `sha-8dffe03…`.
- **`main`, 2026-12-18:** after the fix for [#12](https://github.com/fvw-development-center/typescript-service-template/issues/12), run 50386814372 passed the same gates and published from `main`.
- **Branch dispatch, 2026-12-18** ([#13](https://github.com/fvw-development-center/typescript-service-template/issues/13)): run 50417080268 on `verify/branch-dispatch` at `72ee225`:
  - It passed the same gates.
  - It kept the scan, SBOM, image transfer and published-image evidence (revision `72ee225`, digest `sha256:d2dadff…`).
  - It published only `branch-verify-branch-dispatch-72ee225…` (plus the publisher's run-scoped `candidate-…` tag) and left `main` on `sha256:063d054…`.
- **Architectures:** published images are amd64. ARM64 builds and reaches readiness with real PostgreSQL and RabbitMQ on every PR and push to `main` (`arm64-image` job, [ADR-006](decisions/ADR-006-verify-arm64-in-ci.md)).

### Agent guidance

The guards check links in `template/`, and so in every generated service. Links in the root documents are not checked automatically.
