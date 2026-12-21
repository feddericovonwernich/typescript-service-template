# Agent guide

Use only the sections relevant to the assigned task. This service is one DDD bounded context and a standalone pnpm package; do not add source dependencies on another service.

## Rules for every change

- Guards refuse known mistakes mechanically. Keep them in mind on all work, never weaken or bypass one, and when you fix a mistake a program could have refused, add a guard: see [deterministic-guards](.agent/skills/deterministic-guards/SKILL.md) and [the guard history](guards/HISTORY.md).
- Place files where `layout` in [guards/config.json](guards/config.json) allows: the architecture rules match `src/domain/`, `src/application/` and `src/adapters/inbound|outbound/` by path.

## Orientation

- `src/startup.ts` is the composition root; `src/application/` defines application ports, and `src/adapters/` contains infrastructure implementations. Domain and application code must not depend on infrastructure.
- `src/config.ts` validates service configuration. PostgreSQL, RabbitMQ, RabbitMQ management and OTLP URLs are runtime secrets or endpoints; never log or commit credentials.
- Default startup runs HTTP and the outbox dispatcher. To consume messages, provide a real application `MessageHandler` and transaction-scoped unit-of-work factory to `runService`; never add a fake handler.
- Messaging uses at-least-once delivery, per-service queues, a transactional inbox/outbox, retries and dead letters. Broker bindings and retry policy are checked before consuming; see `docs/DESIGN.md` for operational prerequisites and redrive.
- Migrations are in `migrations/` and Protobuf contracts are in `proto/`. The shared gate compares Protobuf and OpenAPI against the trusted base revision when changing contracts.
- Keep `createApp` in `src/app.ts` usable without live infrastructure; the shared gate generates OpenAPI from its route schemas for both the proposed and base revisions. Add HTTP routes to `featureRoutes` in `src/adapters/inbound/http/routes.ts`, registered whether or not their use cases are wired.
- The central quality/security policy is in [service-workflows](https://github.com/fvw-development-center/service-workflows/blob/main/docs/QUALITY-POLICY.md).

## Planning and design

- Read the relevant requirements, contracts and existing decisions before proposing changes. Put use cases and acceptance scenarios in `docs/use-cases/` when requested; use [docs/decisions/](docs/decisions/README.md) for durable architecture decisions.
- State assumptions and keep plans traceable to the request. Do not silently decide business behavior.

## Implementation

- For where a new endpoint, use case, handler, adapter, migration or test goes, follow the worked example in [docs/ADDING-A-FEATURE.md](docs/ADDING-A-FEATURE.md).
- Preserve hexagonal dependency direction; the `architecture-boundaries` guard and the shared quality gate check it.
- Prefer Testcontainers integration tests for service-boundary behavior through real HTTP/message adapters and persistence; they go directly in `test/`. Use unit tests for isolated domain decisions and fast edge cases. Cross-service journeys require a system-level harness.
- Lint rules live in `eslint.config.mjs`: typescript-eslint's `strictTypeChecked` and `stylisticTypeChecked` presets plus a few rules for the service code and the tests alike (`sharedRules`, each commented with the mistake it catches), and Vitest's rules for the tests. The central gate runs ESLint with no warnings allowed. Fix the code a rule flags rather than disabling the rule in a comment or loosening the configuration. A disable comment must name its rules and say why after `--`, and is an error once it suppresses nothing. Rules are configured only in `eslint.config.mjs`, never in a comment. Loosening `eslint.config.mjs`, `tsconfig.json` or `tsconfig.test.json` is refused by the `toolchain-config-not-loosened` guard unless its history entry records why.
- Tests are TypeScript, type-checked with the service code through `tsconfig.test.json` (`pnpm run typecheck` and the `tests-typecheck` guard) and linted with the same strict rules plus Vitest's: no `.only` or skipped tests, and every test asserts. Type fakes with the library's and the service's own types; cast only to hand a partial fake to an API that takes the full type, once where the fake is made.
- Mutation testing of the production code runs only the fast tests in `test/unit/`, which use fakes and never start containers (the `no-containers-in-unit-tests` guard). Give new production code a test there too, or the mutation score drops.
- Fakes take SQL and management API paths and healthy answers from `test/contracts/`, never inline. A container test directly in `test/` must import every name the fakes take from a contract and check it against the real service. The `fake-contracts-verified` guard refuses missing imports and inline SQL or paths, and the `contract-mutation` job (`pnpm run test:contract-mutation`) changes the contract values (strings, objects, functions; not plain numbers) and needs a container test to fail for every change: when you add a value, add the assertion that checks it. The central gate also requires the container tests alone to cover `src/adapters/`, and each of them to import Testcontainers.
- Cover relevant rollback, duplicate delivery, retry, dead-letter and recovery cases. Never weaken quality thresholds or hide failures to make a check pass.

## QA and documentation

- Evaluate requested behavior against its acceptance scenarios and real service boundaries. Report exact commands, results, and unverified risks.
- Update the closest existing documentation when user-visible behavior changes; do not create unrelated documents or modify implementation during a documentation-only task.

## Verification

- Use the pinned Node/pnpm versions and `pnpm install --frozen-lockfile --ignore-scripts`. Enable the authoritative local gate with `git config core.hooksPath .githooks`; it fetches the central gate. Docker is required for integration tests.
- Run `python3 guards/run.py` before handing off: guards, their checks and `pnpm test`. Use `--guards` while iterating.
- PR checks and the hook run the central quality gate; the `guards` job runs on PRs and on pushes to `main`. Mutation testing is a separate manual workflow. See `README.md` and the central policy for commands, evidence and image publishing.
