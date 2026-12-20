# ADR-017: Stricter compiler flags

- **Status:** Accepted
- **Date:** 2026-12-20
- **Issue:** [#48](https://github.com/feddericovonwernich/typescript-service-template/issues/48)

## Context

`tsconfig.json` already had `strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `noImplicitReturns` and `noFallthroughCasesInSwitch`. The community `@tsconfig/strictest` base turns on more flags. They are checked by the compiler, which the central gate already runs, so they cost less than lint rules.

## Decision

All six flags from the issue are on in `tsconfig.json`. `tsconfig.test.json` extends it, so the tests get them too. None was rejected.

- **`noImplicitOverride`:** a method that replaces a base class method says `override`, so renaming the base method cannot silently leave a dead copy.
- **`noPropertyAccessFromIndexSignature`:** a name that comes from an index signature (`process.env`, JSON records, AMQP headers) is read with brackets, `env["SERVICE_HOST"]`. A dot is kept for declared properties, so a reader can tell a checked property from a lookup that may be absent.
- **`noUnusedLocals` and `noUnusedParameters`:** dead variables and parameters fail the build. A parameter that is required by a signature but not used is named with a leading `_`.
- **`verbatimModuleSyntax`:** what an import says is what runs. A type-only import must be `import type`, so it never loads a module at runtime. This pairs with `consistent-type-imports` and `no-import-type-side-effects` (ADR-015).
- **`isolatedModules`:** each file can be compiled on its own, as Vitest and other single-file transpilers do. `verbatimModuleSyntax` already implies most of it. It is listed explicitly so that removing one flag does not drop the other's checks.

## Consequences

- **Only `noPropertyAccessFromIndexSignature` had hits:** 4 in `src/config.ts` (`env.SERVICE_*`) and 18 in tests. They were rewritten to bracket access. Nothing else changed, and the built service is the same.
- **Each flag refused a sample violation when it was adopted** (in the PR for #48). The guide's example feature compiles under them in a generated service.
