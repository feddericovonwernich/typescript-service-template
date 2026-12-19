# Scope and acceptance

What the TypeScript template is for, what it must do, and the evidence that it does. Open work is tracked in [issues](https://github.com/feddericovonwernich/typescript-service-template/issues), never here; this page links them.

**Goal:** a public GitHub template that generates standalone TypeScript microservices with the Rust template's behavioral, quality, security and delivery capabilities, interoperable with generated Rust services.

**Architecture:** one repository per bounded context. Generated services use hexagonal boundaries, PostgreSQL, RabbitMQ, HTTP, Protobuf and OpenTelemetry, and call the public `feddericovonwernich/service-workflows` repository for quality, mutation and image publishing. The messaging design is in [the messaging contract](MESSAGING-CONTRACT.md); the service design is in [template/docs/DESIGN.md](../template/docs/DESIGN.md).

**Stack:** Node.js and pnpm at the versions pinned in `template/.nvmrc` and `packageManager` in `template/package.json`; TypeScript, Fastify, `pg`, `amqplib`, OpenTelemetry, Testcontainers, Vitest, StrykerJS, dependency-cruiser and Buf, pinned in `template/package.json` and its lockfile. The central gate supplies its own pinned analyzers (including Buf and oasdiff) from the service-workflows tools image.

## Constraints

- pnpm only, with frozen installs and lifecycle scripts disabled; runtime images do not ship npm.
- The same central gate runs in PR CI and the local pre-commit hook; mutation testing is manual and separate.
- Production line coverage strictly above 80% and mutation score at least 80%; missing evidence, empty test sets or analyzer errors fail closed.
- Licenses are checked against the approved allowlist; HIGH/CRITICAL vulnerabilities fail unless covered by an approved exception that has not expired.
- Changes to the shared messaging contract require review.

## Repository responsibilities

| Repository | Responsibility |
| --- | --- |
| `typescript-service-template` | Generator, service skeleton, migrations, contracts, tests, guards, hook, caller workflows, agent guidance and user-facing design. |
| `service-workflows` | TypeScript quality and mutation workflows, the pinned tools image, common security and evidence policy, image publishing. Rust entry points keep working. |
| `rust-service-template` | The Rust side of the shared messaging contract, with tests and a migration path. |

## Acceptance and evidence

"Every PR" means the check is required on `main` and ran green on the most recent merged pull request. Results recorded on a date were observed then and are not re-run automatically.

| Capability | Acceptance | Evidence |
| --- | --- | --- |
| Generation | A generated service installs from the committed lockfile, builds and passes its tests; every tracked template file reaches it; two differently named services do not collide in names or queue identities. | Every PR: the central gate generates a service from the PR's commit and installs it from the lockfile, builds it, and runs its tests (which start it against PostgreSQL and RabbitMQ) ([ADR-005](decisions/ADR-005-gate-a-generated-service-on-pull-requests.md)). Every PR and push to `main`: `generate.test.mjs` generates two services and checks their package name and author, that their configuration derives distinct queue names, that every other tracked file is copied unchanged, and that links stay relative. |
| Hexagonal/DDD boundaries | Forbidden dependencies and analyzer failures fail; compliant code passes. | Every PR: central gate with its negative fixture, and the `architecture-boundaries` guard with its fixtures (`guards` job). Both refuse type-only imports, infrastructure reached through local modules, and runtime cycles, with one fixture case each ([service-workflows#26](https://github.com/feddericovonwernich/service-workflows/issues/26)). |
| HTTP and configuration | Startup rejects absent or invalid settings without leaking secrets; liveness works; readiness reflects PostgreSQL and RabbitMQ. | Every PR: `test/unit/service.test.mjs` and `test/service-journey.test.mjs` in the central gate. |
| Persistence | Migrations initialize a clean database; transactional writes commit and roll back. | Every PR: `test/postgres-messaging.test.mjs` (Testcontainers). |
| Messaging | Inbox deduplicates; domain and outbox writes share a transaction; confirms precede sent state; failures retry, dead-letter and redrive without loss in the exercised cases. | Every PR: `test/rabbitmq-messaging.test.mjs` and `test/postgres-messaging.test.mjs` (Testcontainers). |
| Cross-language | Generated Rust and TypeScript services exchange real Protobuf messages through RabbitMQ in both directions. | Recorded before 2026-12-07 with `interop/run.sh`, both directions, including non-UTF-8 payloads; not run in CI. Migration of populated legacy Rust state verified on 2026-12-18 with `interop/legacy-migration/run.sh` ([#16](https://github.com/feddericovonwernich/typescript-service-template/issues/16), [ADR-008](decisions/ADR-008-migrate-legacy-rust-state-to-the-owning-service.md)): real legacy queues, retries, dead letters and pending outbox rows; queued messages moved to their single owner with the same ID, type, bytes and retry count, and pending rows published as new-topology events by the current Rust template; no message lost; not run in CI. |
| API and schema contracts | Buf and oasdiff accept additive changes and reject incompatible ones against the trusted base. | Every PR: the central gate compares that PR's Protobuf and OpenAPI with the trusted base. service-workflows' `tests/typescript-central-checks.py` shows additive Protobuf accepted and breaking Protobuf and OpenAPI rejected; an additive OpenAPI change is not tested there. |
| Observability | Traces and metrics reach an OTLP receiver; sensitive configuration is absent from logs. | Every PR: `test/unit/telemetry.test.mjs` (OTLP export) and `test/unit/service.test.mjs` (configuration errors do not echo secrets). `test/log-secrets.test.mjs` runs the built entrypoint (`node dist/main.js`) with credential-bearing database, RabbitMQ, management and OTLP URLs, captures stdout and stderr through startup, readiness, an unknown route, shutdown and a database-authentication failure, and finds no credential. |
| Test quality | Testcontainers exercises PostgreSQL and RabbitMQ; line coverage strictly above 80%, with exactly 80% and missing coverage failing. | Every PR: central gate coverage threshold. service-workflows' `tests/typescript-policy.py` shows exactly 80% and an empty report failing. |
| Mutation | The manual workflow fails below 80% and on missing evidence, and never runs for PRs or the hook. | Thresholds tested centrally. Mutation runs the fast tests in `template/test/unit/` against every production file ([ADR-009](decisions/ADR-009-mutation-runs-the-fast-tests-only.md)). The central gate passed locally on its image with 3 test runners: 852 of 982 mutants detected (86.76%) in 5 min 38 s. |
| Security and evidence | Licenses and vulnerabilities are evaluated from full reports; exceptions need owner approval; evidence names the source revision. | Every PR: central gate license, Trivy and exception-review checks. |
| Publishing | Main and branch dispatches derive tags from trusted context, scan the image, generate an SPDX SBOM, and retain digest and source evidence; a branch dispatch publishes only `branch-<slug>-<sha>` and never moves `main` or `sha-<sha>` ([ADR-007](decisions/ADR-007-branch-dispatch-publishes-only-its-branch-tag.md)). | Main verified on 2026-12-07 through the protected merge of #4: run 47756067253 passed the image smoke test with real PostgreSQL and RabbitMQ, the HIGH/CRITICAL Trivy gate and SPDX SBOM generation, and published `sha256:aad4213…` tagged `main` and `sha-8dffe03…`. Verified again on 2026-12-18 after the fix for [#12](https://github.com/feddericovonwernich/typescript-service-template/issues/12): run 50386814372 passed the same gates and published from `main`. Branch dispatch verified on 2026-12-18 ([#13](https://github.com/feddericovonwernich/typescript-service-template/issues/13)): run 50417080268 on `verify/branch-dispatch` at `72ee225` passed the same gates, retained the scan, SBOM, image transfer and published-image evidence (revision `72ee225`, digest `sha256:d2dadff…`), published only `branch-verify-branch-dispatch-72ee225…`, and left `main` on `sha256:063d054…`; published images are amd64; ARM64 builds and reaches readiness with real PostgreSQL and RabbitMQ on every PR and push to `main` (`arm64-image` job, [ADR-006](decisions/ADR-006-verify-arm64-in-ci.md)). |
| CI/local parity | The hook and PR workflow call the same central gate and fail on missing tools, reports or checks. | `template/.githooks/pre-commit` and `quality.yml` both call the central gate; the hook also runs the guards. |
| Guards | Known agent mistakes are refused mechanically, with a recorded reason for each rule. | Every PR and push to `main`: `guards` job; rules and reasons in [template/guards/HISTORY.md](../template/guards/HISTORY.md). |
| Agent guidance | `AGENTS.md` routes each task to what to read, without unrelated documents. | [AGENTS.md](../AGENTS.md), [template/AGENTS.md](../template/AGENTS.md) and the deterministic-guards skill. The guards check links in `template/` (and so in every generated service); links in the root documents are not checked automatically. |

Typical CI time on 2026-12-18: the central gate 4 to 7 minutes, `guards` under a minute, `generator` about 15 seconds.
