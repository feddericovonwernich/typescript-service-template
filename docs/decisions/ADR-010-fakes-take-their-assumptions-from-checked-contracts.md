# ADR-010: Fakes take their assumptions from contracts that container tests check

- **Status:** Accepted
- **Date:** 2026-12-19
- **Issue:** [service-workflows#31](https://github.com/fvw-development-center/service-workflows/issues/31)

## Context

[ADR-009](ADR-009-mutation-runs-the-fast-tests-only.md) moved most testing into fast tests with fakes in `template/test/unit/`. Those fakes wrote what they assume about the real services inline:

- the exact SQL the PostgreSQL adapter sends;
- the RabbitMQ management API paths, and the shape of its answers about connections, feature flags, the retry queue and its policy, and bindings.

If one of those assumptions is wrong, every fast test still passes and the adapter fails against the real service. Only the container tests could catch it, and nothing tied them to what the fakes assume.

Separately, service-workflows' gate now requires the tests outside `test/unit/` to cover the adapters on their own ([its ADR-001](https://github.com/fvw-development-center/service-workflows/blob/main/docs/decisions/ADR-001-integration-evidence-is-adapter-coverage.md)). That proves the adapters ran against real services, but not that the fakes agree with those services.

## Options

1. **Review only:** ask reviewers to keep fakes and container tests in step. Nothing refuses drift.
2. **Record real responses and replay them in the fakes.** This needs recording tooling and refreshing whenever RabbitMQ is upgraded, and the replayed responses carry far more than the adapters read.
3. **Shared contract modules, checked against real services:** fakes build their SQL, paths and healthy responses from `test/contracts/`, and container tests check that the real services agree with the same modules. A guard refuses a contract that either side does not use, and inline SQL or management paths in `test/unit/`.

## Decision

Option 3.

- `test/contracts/postgres.mjs` holds the adapter's SQL. `test/postgres-messaging.test.mjs` runs `PREPARE` on each statement against the migrated schema, which resolves tables, columns and types.
- `test/contracts/rabbitmq-management.mjs` holds the management paths and the parts of each answer the adapters read. `test/rabbitmq-management.test.mjs` declares the topology on a real broker, applies the retry policy from the same module, and checks that each real answer contains the fixture.
- The guard `fake-contracts-verified` refuses a contract module that no fake imports, and any name a fake imports from it that no container test directly in `test/` imports. Fakes are the tests in `test/unit/` and helpers elsewhere in `test/`. It reads tests with the service's own TypeScript parser (`template/guards/rules/js_facts.mjs`), so only runtime imports count (declarations, `import()`, `require()` and re-exports; not comments, strings or type-only imports), with paths resolved against the importing file. The guard also refuses SQL (in any case, escapes decoded) and `api/` paths in any string, template or regular-expression literal in a fake, except test titles. Review showed that regular expressions and then a hand-written lexer kept missing cases, so the parser replaced both. Negative cases override a contract's healthy answer; deliberately malformed answers may stay inline.
- The two tests in `postgres-messaging` that started no container are removed. `test/unit/messaging-contract.test.mjs` already covers what they checked.

## Update (2026-12-19)

[ADR-011](ADR-011-mutation-test-the-fake-contracts.md) mutation-tests the contracts against the container tests on every PR, so a contract value that a container test imports but does not check now fails (for the changes Stryker makes). It found nine such values when it was introduced.

## Consequences

- Changing an SQL statement or reading a new management field means changing the contract module, and a container test checks it against the real service.
- Proved locally: a wrong column in the SQL contract, or a wrong feature-flag state in the management contract, fails the container tests. Each fake and container test passes with the correct contracts.
- `rabbitmq-management` starts one more broker in the PR gate, about 15 seconds.
- The guard needs the dependencies installed, like `architecture-boundaries`; without them it refuses. It cannot tell whether a container test asserts what it imports, or catch a healthy answer invented inline without a path or SQL, or SQL assembled from pieces. Review covers those; its history entry lists them.
- Not covered: other behaviour the fakes stand in for, such as amqplib channel semantics and `pg` pool behaviour. The container tests still exercise those, and the central gate requires them to cover the adapters.
