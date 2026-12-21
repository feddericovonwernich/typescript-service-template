# ADR-009: Mutation testing runs only the fast tests in test/unit

- **Status:** Accepted
- **Date:** 2026-12-19

## Context

Issue [#14](https://github.com/fvw-development-center/typescript-service-template/issues/14) asked for a real run of the manual mutation workflow. Once [#28](https://github.com/fvw-development-center/typescript-service-template/pull/28) let Stryker start, the first full run showed two problems with the same cause:

- **Time.** The template had 9 tests in 6 files, and the ones that cover the messaging code start PostgreSQL and RabbitMQ through Testcontainers. Stryker reruns covering tests for every mutant, so 982 mutants took 36 minutes locally on 23 parallel test runners. A GitHub runner gives about 3, and CI run 50417052021 was cancelled after nearly three hours with no result.
- **Score.** It scored 66.29% against the 80% threshold. A few end-to-end journeys could not tell apart most of the decisions in the retry policy checks, the consumer, the publisher and the HTTP app.

The central gate (service-workflows' `mutation_ok`) refuses a mutation report that leaves out any production source file. A service therefore cannot shrink what is mutated to pass.

## Options

1. **Mutate against all tests and give the job hours.** This keeps the container tests, but it is slow and the score stays at 66%.
2. **Exclude the wiring files (`main.ts`, `startup.ts`, `telemetry.ts`) from mutation.** The central gate refuses such a report, and weakening that check would let any service hide code from the gate.
3. **Write fast tests that use fakes in `test/unit/` and run mutation only against them.** Every file is still mutated. The container tests keep running in the PR quality gate.

## Decision

Option 3.

- `stryker.config.mjs` sets `vitest.dir` to `test/unit` and mutates every production file.
- `test/unit/` holds 73 tests. They use fakes for amqplib, pg, the migration runner, the management API, the OpenTelemetry providers and the HTTP app, and none of them starts a container.
- The guard `no-containers-in-unit-tests` refuses `testcontainers` in `test/unit/`. The layout admits only test files there.
- Unit test file names avoid "postgres" and "rabbitmq". The central gate's integration check matches those words in test file names, so a fast test must not stand in for a container test.

## Consequences

- **Measured locally:** the central gate (`run-typescript-quality --mutation`, same image as CI), capped at 3 test runners, ran all 982 mutants in 5 minutes 38 seconds and passed: 852 detected, a score of 86.76%. The 36-minute run above used 23 runners. All 73 fast tests run in about 5 seconds.
- **Leaks fail fast:** tests in `test/unit/` stop anything they start, even when they fail. A service, SDK or polling loop left running by one mutant's run made later, unrelated mutants time out, and each timeout restarts a Stryker test runner. One such run took 63 minutes.
- **What mutation now measures:** whether the fast tests catch bugs. Behaviour that only a real broker or database shows, such as the broker's own retry policy, is checked by the container tests in the PR gate, not by mutation.
- **New production code** needs a test in `test/unit/`, or the mutation score falls. The guidance in `template/AGENTS.md` says so.
- **The PR gate leans less on the container tests.** The fast tests alone give about 99% line coverage, so the gate's 80% line-coverage threshold no longer needs any container test. What still needs them is the central `integration_ok` check, and that only asks for one passing assertion in a test file named for Postgres and one named for RabbitMQ. Some contracts are defined by the fakes themselves (management API shapes, the exact SQL, retry-policy fields), and only the container tests check them against real services. A stronger central integration check is tracked in [service-workflows#31](https://github.com/fvw-development-center/service-workflows/issues/31). Until then, keep the container tests substantive: reviewers should refuse a change that thins them.
- **Update (2026-12-19):** service-workflows#31 is resolved. The central gate now requires the tests outside `test/unit/` to cover the adapters on their own ([service-workflows ADR-001](https://github.com/fvw-development-center/service-workflows/blob/main/docs/decisions/ADR-001-integration-evidence-is-adapter-coverage.md)), and it no longer matches test file names. [ADR-010](ADR-010-fakes-take-their-assumptions-from-checked-contracts.md) ties the fakes' assumptions to the container tests.
- **CI timing:** dispatched run 50470194101 passed in 8 minutes (6 in the mutation gate): 851 of 982 detected, 86.66%. [service-workflows#32](https://github.com/fvw-development-center/service-workflows/pull/32) stops the central mutation job after 30 minutes, so a run that hangs or regresses fails within half an hour instead of running for six.
