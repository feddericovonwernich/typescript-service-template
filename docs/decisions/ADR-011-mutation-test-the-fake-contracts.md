# ADR-011: Mutation-test the fake contracts against the container tests

- **Status:** Accepted
- **Date:** 2026-12-19
- **Issue:** [#33](https://github.com/feddericovonwernich/typescript-service-template/issues/33)

## Context

[ADR-010](ADR-010-fakes-take-their-assumptions-from-checked-contracts.md) has the fakes take their SQL and management API answers from `template/test/contracts/`, and its guard requires a container test to import every contract value a fake uses. Importing is not checking. A mutation run of the contracts against the container tests found 9 of 36 changes that no test noticed:

- `toMatchObject` and `objectContaining` check a subset, so a fixture emptied to `{}` matched any broker answer (a connection, a feature flag, the retry queue and its arguments, both bindings).
- An empty `sql` object left the parity loop with nothing to prepare.
- The retry policy's `dead-letter-exchange` is written to the broker by the test and read back; RabbitMQ accepts any value, and the queue's own `x-dead-letter-exchange` argument overrides it.

## Options

1. **Stryker over `test/contracts/` with only the container tests that import a contract, on every PR.** Measured: 35 mutants in about 45 seconds, since only two container files run.
2. **The same in the manual mutation workflow only.** The issue proposed this, expecting a container start per mutant to be too slow for PRs. It is not, and a manual run enforces nothing.
3. **Review only.** Missed all nine above.

## Decision

Option 1.

- `template/stryker.contracts.config.mjs` mutates `test/contracts/`. It keeps in Stryker's sandbox only the container tests directly in `test/` that import `./contracts/`, so the fast tests, which import the contracts too, cannot kill a mutant without a real service. Every mutant must be killed (threshold 100).
- `pnpm run test:contract-mutation` runs it, and the `contract-mutation` job runs that on every PR and push to main, in this repository and in generated services.
- The container tests now say what the fakes rely on: exactly one entry of a list answer matches each list fixture; a fixture built for another connection, vhost or queue does not match; and the parity loop prepares at least one statement.
- A value no real-service answer depends on is marked `// Stryker disable next-line <mutator>: <reason>` in the contract. The retry policy's `dead-letter-exchange` is the only one.

## Consequences

- A contract value that no container test checks fails the PR. Adding a value to a contract means adding the assertion that kills its mutants.
- Stryker changes each value only in its own ways (an empty string, an empty object, a function returning nothing). A test that notices those but would miss a subtler change, such as one wrong column name, still passes; the prepared statements and the broker comparisons catch most of those.
- A disable comment is a claim a reviewer has to accept. The guard does not police them.
- Cost: one CI job of about a minute plus install, with Docker on the runner.
