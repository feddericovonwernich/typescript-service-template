# TypeScript Microservice Template Implementation Plan

**Status:** Implementation in progress; the design and shared messaging contract are approved.

**Release blocker:** Service-image delivery remains unverified; full mutation testing is deferred at the user's request.

**Direction:** Use pnpm only. The unreleased template's pnpm version becomes the baseline; compatibility with the earlier npm draft is out of scope.

**Goal:** Create a public GitHub template repository that generates standalone TypeScript microservices with the Rust template's behavioral, quality, security, and delivery capabilities, and prove interoperability between generated Rust and TypeScript services.

**Architecture:** One repository per bounded context. Generated services use hexagonal boundaries, PostgreSQL, RabbitMQ, HTTP, Protobuf, and OpenTelemetry. Both language templates call the existing public `feddericovonwernich/service-workflows` repository, with language-specific gates and shared policy only where the implementation is genuinely common.

**Stack:** Node.js LTS, TypeScript, pnpm, Fastify, `pg`, `amqplib`, OpenTelemetry, Testcontainers, Vitest, StrykerJS, dependency-cruiser, Buf, and oasdiff. Pin compatible, supported versions.

**Scope and constraints**
- No changes to `importaciones-os`; no domain-specific workflows, deployment platform, or UI.
- Create the TypeScript template as its own public GitHub repository; do not duplicate the central workflow repository. Generated services may remain private.
- Preserve the Rust quality gate and existing service compatibility while adding TypeScript support.
- Use the same central gate in PR CI and the local pre-commit hook. CI mutation testing is manual and separate.
- Require production line coverage strictly greater than 80% and mutation score at least 80%; missing evidence, empty test sets, or analyzer errors fail closed.
- Retain the Rust license allowlist; apply the separately approved TypeScript license additions. Preserve HIGH/CRITICAL vulnerability gating, approved expiring exceptions, scoped permissions, evidence, and GHCR publication.
- The shared messaging contract was approved before implementation; future changes to it require review.

## Approved pnpm migration

- Pin Node.js 26.13.0 and pnpm 12.27.0, use `pnpm-lock.yaml` and frozen installs with lifecycle scripts disabled. Install a verified pnpm release in the shared tools image; runtime images do not ship npm.
- Replace npm-specific generator, local hook, CI, caching, licensing, vulnerability, evidence, trusted-baseline, mutation and image-build paths. Preserve the existing thresholds, mandatory centralized analyzers, approved licenses, fail-closed behavior and manual-only mutation workflow.
- Generate trusted-base contracts from the pnpm baseline. Do not retain an npm compatibility path.
- Verify cold and warm installations, clean and adversarial license and vulnerability cases, contract compatibility, integration journeys, real Rust/TypeScript interoperability, and production and tools image scans. A tools-image scan alone does not establish that bundled native code is vulnerability-free.
- A disposable pnpm tools-image probe ran pnpm offline as a non-root user, contained tar 8.1.0, and produced zero HIGH/CRITICAL Trivy findings. The probe is not a production image or a full migration check.

Local pnpm gate: eight service tests passed with 85.79% line coverage; the tools and runtime image scans found no HIGH/CRITICAL vulnerabilities. Publishing and CI verification remain open.

### Execution

1. In `typescript-service-template`, migrate `template/package.json`, its lockfile, `generate.mjs`, generator tests, `template/Dockerfile`, and service guidance. Generate distinct services and check frozen installs, image build, and runtime startup.
2. In `service-workflows`, migrate `Dockerfile.typescript-quality-tools`, reusable TypeScript quality/mutation workflows, `scripts/run-typescript-quality`, `scripts/typescript-{quality-gate,mutation-gate,tools,checks,policy}`, evidence schemas, and their existing tests. Keep checks centrally owned and use a lockfile-keyed pnpm store plus the separate verified-artifact and Trivy database caches.
3. Make trusted-base checks in `scripts/typescript-checks` install from `pnpm-lock.yaml` and compare against the trusted base revision; reject missing or rewritten baselines.
4. Update license enumeration and security evidence for pnpm lockfile v9, including dev and platform-optional dependencies; test forged metadata, altered integrity, missing reports, exact coverage thresholds, and mutation inventory tampering.
5. Generate fresh services; run the shared local gate, affected centralized tests, trusted-base breaking/additive cases, cross-language journeys, production/tools image scans, and cold/warm cache measurements. Run mutation only through its manual workflow. Publish a verified immutable tools-image digest before merging callers or claiming CI readiness.

## Repository responsibilities

| Repository | Responsibility |
| --- | --- |
| `typescript-service-template` (new) | Generator, TypeScript service skeleton, migrations, contracts, tests, hook, caller workflows, `AGENTS.md`, and user-facing design. |
| `service-workflows` (existing) | TypeScript quality and mutation workflows, pinned tools image, common security/evidence policy and image-publishing support. Keep Rust entry points working. |
| `rust-service-template` (existing) | Any agreed message-routing/envelope changes needed for interoperability, with tests and an explicit migration path. |

## Parity and acceptance matrix

| Capability | Acceptance evidence |
| --- | --- |
| Generation | Generate two differently named services; clean install from committed lockfiles, compile, and run; generated names and queue identities do not collide. |
| Hexagonal/DDD boundaries | Valid project passes; deliberately forbidden domain-to-adapter import and analyzer failure both fail. No cross-service source dependencies. |
| HTTP and configuration | Startup rejects absent/invalid settings without leaking secrets; liveness works; readiness reflects actual PostgreSQL and RabbitMQ availability. |
| Persistence | SQL migrations initialize a clean database; transactional writes commit and rollback correctly. |
| Messaging | Inbox deduplicates; domain writes and outbox persistence share a transaction; broker confirms precede sent-state update; failed deliveries retry, dead-letter, and redrive without message loss in the exercised cases. |
| Cross-language | A generated Rust and a generated TypeScript service exchange real Protobuf messages through RabbitMQ in both directions. Verify routing, binary payloads, stable IDs, type metadata, duplicates, and failure/retry behavior. |
| API and schema contracts | Generate OpenAPI; Buf and oasdiff accept an additive change and reject representative incompatible changes. |
| Observability | Traces and metrics are exported to an OTLP test receiver; sensitive configuration is absent from logs. |
| Test quality | Testcontainers exercises PostgreSQL and RabbitMQ. Strictly greater than 80% production line coverage is enforced; exactly 80% and missing coverage fail. |
| Mutation | Manual workflow fails on a production mutation score below 80%, succeeds at 80% or above, and does not pass on missing/no mutation evidence. It never runs for PRs or the hook. |
| Security and evidence | Dependency licenses and vulnerability severity are evaluated from full reports; invalid/expired exceptions fail; changed exceptions require the same current-head owner approval as Rust; evidence identifies source revision. |
| Publishing | Main and selected-branch dispatch derive tags from trusted GitHub context, scan the built image, generate SPDX SBOM, and retain digest/source evidence. Branch dispatch never updates `main`. |
| CI/local parity | Local hook and PR workflow call the same central gate and fail on unavailable tools, missing reports, or failed checks. |
| Agent guidance | `AGENTS.md` provides task-specific navigation and operations without requiring unrelated documentation or tests. |

## Work packages

### 1. Establish contracts and resolve publication prerequisite

- [x] Inspect current Rust publisher, consumer, envelope metadata, queue declarations, transaction boundaries, and retry semantics. Record the current wire and operational behavior before changing it.
- [x] Specify one language-neutral contract: Protobuf bytes; message ID and type metadata; explicit destination/routing; per-service queue, retry, and dead-letter ownership; at-least-once guarantees; confirmation, duplicate, redrive, and ordering semantics. Decide how existing `service.messages` users migrate without silent message loss.
- [ ] Fix the known existing reusable publisher permission mismatch: the nested quality job requests `pull-requests: read`, but the template publisher caller currently grants none. Preserve least privilege and verify both main and branch-dispatch behavior. This is a prerequisite for claiming TypeScript publishing parity, not evidence that the current publisher works.
- [x] Review and approve the message contract and migration before changing Rust behavior. Preserve old in-flight messages through an explicit cutover procedure; do not add a permanent compatibility shim.
- Populated legacy-queue and pending-outbox migration testing is deferred; do not treat existing-message migration as verified by the new-template interoperability tests.

### 2. Create the TypeScript template and runtime

- [x] Create the public template repository and generator. Record exact service-name and owner inputs, output paths, validation, and the command for generating a service. Generate two fixtures with distinct names.
- [x] Pin Node, pnpm, TypeScript, and dependencies; commit the lockfile. Check package engines, licenses, and maintained releases. Run locked installation, formatting, linting, typecheck, and production compilation.
- [x] Implement composition root, validated environment configuration, graceful shutdown, Fastify liveness/readiness, PostgreSQL pool, migrations, and OTLP telemetry. Integration-test startup failure, dependency readiness, and telemetry export.
- [x] Add a failing architecture fixture and dependency-cruiser rules for domain/application/adapters/composition root. Exercise both compliant and forbidden dependency graphs.

### 3. Implement message safety and Rust interoperability

- [ ] Implement the approved Protobuf contract and messaging envelope in both templates, with service-specific queue identities. Include clean migration of the Rust template's existing fixed queue behavior.
- [x] Implement PostgreSQL transactional outbox and inbox, RabbitMQ confirms and message acknowledgements, retry/dead-letter routing, and operator-invoked redrive. A handler and its unit of work are explicitly supplied; no fake business handler is shipped.
- [x] Test transaction rollback, duplicate delivery, retry exhaustion, malformed messages, failed publishes, pending outbox recovery, dead-letter, and redrive using real PostgreSQL/RabbitMQ containers.
- [x] Run Rust-to-TypeScript and TypeScript-to-Rust integration journeys against the same broker and shared contract. Include non-UTF-8 binary payloads and assert service isolation.

### 4. Add TypeScript quality workflows

- [x] Add a pinned TypeScript quality-tools image and reusable quality workflow to `service-workflows`; leave Rust workflow entry points, names, and requirements intact.
- [x] Run formatting, linting, typechecking, compilation, unit/integration tests, production-only line coverage, architecture checks, contract checks, license checks, and dependency scans; emit validated machine-readable evidence.
- [x] Implement and test the existing central exception schema and PR owner-approval rules for TypeScript dependencies. Fail on unknown licenses unless an approved, unexpired exception applies. Preserve the complete findings report even when the severity gate filters it.
- [x] Add manual StrykerJS mutation workflow and evidence; verify threshold boundaries and no-evidence failure. Do not add mutation to PRs or hooks.
- [x] Add an opt-in pre-commit hook that fetches the same central gate, fails closed, and accepts no weaker local thresholds.
- [x] Cache lockfile-keyed pnpm dependencies and BuildKit layers; compare a cold and subsequent warm run while verifying tests actually execute. Do not cache secrets or treat a hit as a passed check.
- [x] Compare current Protobuf and generated OpenAPI against contracts from the trusted base revision, including generated-template and initial-service cases; reject rewritten PR baselines.
- [x] Approve the pnpm-only design and retain trusted-base, license, and security checks for future pnpm revisions.
- [x] Migrate the TypeScript template, tools image, central gates, caches, and agent guidance to pnpm.
- [ ] Verify real CI mutation evidence and ARM64 execution; pnpm installation, local quality gate, interoperability, and amd64 image scans have passed.

### 5. Image delivery and operational guidance

- [ ] Extend the existing reusable image publisher only where necessary to support TypeScript; retain Rust coverage and least-privilege permissions. Build a production image from locked dependencies and smoke-test readiness with real PostgreSQL and RabbitMQ.
- [ ] Scan image vulnerabilities, generate an SPDX SBOM, retain reports and immutable image/source evidence, and publish main/SHA or branch/SHA tags from trusted event context.
- [ ] Add task-specific `AGENTS.md`, a generation and operation README, service design, message contract navigation, queue-isolation guidance, test instructions, central workflow links, and required branch protection checks.

### 6. End-to-end acceptance and handoff

- [x] Create a fresh generated TypeScript fixture and run the entire central quality gate and image smoke check. Verify failure cases in the matrix, not only a green path.
- [x] Run the cross-language interoperability suite and Rust regression checks, including unchanged Rust quality behavior.
- [x] Run real PR quality and subsequent warm-cache CI.
- [ ] Verify manually dispatched branch image publication, including artifacts, tags, and evidence; exercise main publication through the protected merge path.
- [ ] Run the real manual mutation workflow; deferred at the user's request.
- [x] Configure and verify template and workflow repository protections; ordinary PRs require zero approvals, while quality-exception changes require approval.
- [ ] Record exact versions, observed checks, artifacts, timing, and any remaining limitations. Do not claim dark-factory readiness from coverage or mutation scores alone.

## Evidence and open risks

- Generated pnpm service: local quality gate passed eight tests with 85.79% line coverage; real pnpm trusted-base contracts and centralized negative-case tests passed.
- A generated Rust service and the pnpm-installed TypeScript service exchanged messages in both directions through real RabbitMQ and PostgreSQL.
- Tools and production images passed HIGH/CRITICAL Trivy scans; the production image reached readiness with real PostgreSQL and RabbitMQ. ARM64 archive integrity was verified, but execution could not be tested without emulation.
- The GitHub PR gate passed cold in 5m45s and warm in 5m43s. All three caches restored; license verification fell from about 54s to 21s, but overall runtime did not materially improve.
- The pnpm tools image was published by [service-workflows#20](https://github.com/feddericovonwernich/service-workflows/pull/20) and is anonymously pullable by its verified immutable digest. The pinned local gate passed; the reusable workflows were merged in [PR #21](https://github.com/feddericovonwernich/service-workflows/pull/21).
- Rust PR #6 CI was canceled during active, cold dependency compilation after approximately 30 minutes; no CI pass is claimed. Full-service mutation testing, service-image publication, and populated legacy-message migration remain unverified.

## References

- Rust template design: `rust-service-template/docs/DESIGN.md`.
- Central policy: `https://github.com/feddericovonwernich/service-workflows/blob/main/docs/QUALITY-POLICY.md`.
- Node release status: `https://nodejs.org/en/about/previous-releases`.
- StrykerJS Vitest runner: `https://stryker-mutator.io/docs/stryker-js/vitest-runner`.
- dependency-cruiser: `https://github.com/sverweij/dependency-cruiser`.
- Testcontainers modules: `https://node.testcontainers.org/modules/postgresql/` and `https://node.testcontainers.org/modules/rabbitmq/`.
