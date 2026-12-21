# ADR-014: Tests are TypeScript, type-checked and linted like the service code

- **Status:** Accepted
- **Date:** 2026-12-20
- **Issue:** [#45](https://github.com/fvw-development-center/typescript-service-template/issues/45)

## Context

All 24 files under `template/test/` were `.mjs`. `tsconfig.json` includes only `src/**/*.ts`, and `eslint.config.mjs` applied `strictTypeChecked` only to `src/**/*.ts`, so no type checker or TypeScript lint rule read a test. Agents write most of the tests in generated services, and mutation testing (ADR-009, ADR-011) trusts them.

`tsconfig.json` cannot simply include `test/`. The central quality gate builds `dist/` with `tsc -p tsconfig.json` (its `rootDir` is `src`), and type-checks only what that file includes.

## Options

1. **Convert the tests to `.ts`, with a second configuration `tsconfig.test.json` (extends `tsconfig.json`, includes `src/` and `test/`, emits nothing).** Lint the tests with the same type-aware rules, and enforce the type check with a guard rule, since the gate never reads the second configuration.
2. **Keep `.mjs` and type-check with `checkJs` and JSDoc.** Weaker inference and awkward types for fakes, and the tests would still read differently from the code they test.
3. **Vitest's typecheck mode.** It reports type errors as tests. Each test file would also run as a type test, and the central gate counts tests per pass, so its partition checks would see different totals.

## Decision

Option 1.

- Tests, test helpers (`test/support/`) and the fakes' contracts (`test/contracts/`) are `.ts`. The layout no longer accepts `.mjs` there, and `test/support/` now accepts only `.ts`.
- `tsconfig.test.json` adds `allowImportingTsExtensions`, so tests import `.ts` files directly, as Vitest resolves them.
- `pnpm run typecheck` checks both configurations. The `tests-typecheck` guard rule generates the Protobuf code and runs `tsc -p tsconfig.test.json`, so the `guards` CI job refuses a test that does not type-check.
- `eslint.config.mjs` lints `test/**/*.ts` and `vitest.config.ts` with `strictTypeChecked` through `tsconfig.test.json`, plus `@vitest/eslint-plugin`'s recommended rules. `no-focused-tests`, `no-disabled-tests`, `expect-expect` and `valid-expect` (always awaited) are errors.
  - `@vitest/eslint-plugin` is pinned at 1.6.27, the last version that supports TypeScript 5.9.3, which the central gate pins.
- One rule is off for tests: `@typescript-eslint/require-await`, because fakes implement async interfaces without awaiting anything.
- Casts are allowed in tests only to hand a partial fake to an API typed with the full library type, written once where the fake is created, with a comment. The only other exceptions are a Vitest matcher read through the one method a test calls (`asymmetricMatch` in `test/rabbitmq-management.test.ts`, since Vitest types matchers as `any`), and two helpers in `test/support/wiring.ts`:
  - `wiredLike` (ADR-013) casts its Proxy, since TypeScript cannot describe an object that answers every property name.
  - `mockedUseCases` passes the use cases of a test that mocks `routes.ts` with its own feature as the service's `UseCases`, which the mocked routes never read. The test types them as its own feature's shape first.

## Consequences

- Converting found only typing gaps, no hidden bugs. It added assertions where tests asserted nothing (two tests) and narrowed values with `assert` instead of `!`. Moving fakes into `test/support/` kept each file under the size limit, so the baseline entry for `test/rabbitmq-messaging.test.mjs` is gone.
- A mutation run of `src/` against the converted unit tests gives the same result as before, mutant for mutant (815 killed, 116 survived). Contract mutation still kills all 36 mutants.
- A new test, fake or contract in a generated service must type-check. The guide's examples are TypeScript too.
- Root `*.mjs` files (Stryker configuration, the generator) stay outside both the type check and the type-aware lint.
