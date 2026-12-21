# ADR-011: Mutation-test the fake contracts against the container tests

- **Status:** Accepted
- **Date:** 2026-12-19
- **Issue:** [#33](https://github.com/fvw-development-center/typescript-service-template/issues/33)

## Context

[ADR-010](ADR-010-fakes-take-their-assumptions-from-checked-contracts.md) has the fakes take their SQL and management API answers from `template/test/contracts/`, and its guard requires a container test to import every contract value a fake uses. Importing is not checking. A mutation run of the contracts against the container tests found 9 of 36 changes that no test noticed:

- `toMatchObject` and `objectContaining` check a subset, so a fixture emptied to `{}` matched any broker answer (a connection, a feature flag, the retry queue and its arguments, both bindings).
- An empty `sql` object left the parity loop with nothing to prepare.
- The retry policy's `dead-letter-exchange` was written to the broker by the test and read back, so a changed value changed both sides. The broker accepts any value (the queue's own `x-dead-letter-exchange` argument overrides it), but the service's own retry-policy check requires `""`.

## Options

1. **Stryker over `test/contracts/` with only the container tests that import a contract, on every PR.** Measured: 36 mutants in about 45 seconds, since only two container files run.
2. **The same in the manual mutation workflow only.** The issue proposed this, expecting a container start per mutant to be too slow for PRs. It is not, and a manual run enforces nothing.
3. **Review only.** Missed all nine above.

## Decision

Option 1.

- `template/stryker.contracts.config.mjs` mutates `test/contracts/`. Of the test files, it keeps in Stryker's sandbox only the container tests directly in `test/` that import a module in `test/contracts/`, read with the guard's TypeScript import reader (`guards/rules/js_facts.mjs`), so the fast tests, which import the contracts too, cannot kill a mutant without a real service. `test/unit/` is left out whole, other test files by escaped name (Stryker reads them as globs), and helpers such as `test/support/` stay. A helper that a selected container test imports must not import a contract itself, since it would be a fake: the configuration refuses to load otherwise.
- Every mutant must be `Killed`. Stryker's score counts a timed-out mutant as detected and leaves runtime and compile errors out, so `node stryker.contracts.config.mjs --check` reads the report afterwards and fails on any other status, or on no mutants. Each mutant gets 60 seconds on top of Stryker's own allowance from the initial run, well above a container start's variance.
- `pnpm run test:contract-mutation` runs both, and the `contract-mutation` job runs that on every PR and push to main, in this repository and in generated services.
- The container tests now say what the fakes rely on: exactly one entry of a list answer matches each list fixture; a fixture built for another connection, vhost or queue does not match; and the parity loop prepares at least one statement. The management test also runs the service's own `verifyBrokerIdentity` and `verifyRetryPolicy` against the real broker, which kills the `dead-letter-exchange` mutant.
- No contract value is exempt. If one ever has to be, mark it `// Stryker disable next-line <mutator>: <reason>` in the contract; `--check` still refuses it, so the exemption also has to change the check, in review.

## Consequences

- A contract value that no container test checks, among the mutants Stryker generates, fails the PR. Adding a value to a contract means adding the assertion that kills its mutants.
- Stryker changes values only in its own ways: strings to empty ones, objects to `{}`, functions to returning nothing, booleans, arrays and conditions. It does not change ordinary numbers, so a numeric contract value is not covered on its own. A test that notices those changes but would miss a subtler one, such as one wrong column name, still passes; the prepared statements and the broker comparisons catch most of those.
- Cost: one CI job of about a minute plus install, with Docker on the runner.
