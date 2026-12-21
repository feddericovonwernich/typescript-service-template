# ADR-017: Stricter compiler flags

- **Status:** Accepted
- **Date:** 2026-12-20
- **Issue:** [#48](https://github.com/fvw-development-center/typescript-service-template/issues/48)

## Context

`tsconfig.json` already had `strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `noImplicitReturns` and `noFallthroughCasesInSwitch`. The community `@tsconfig/strictest` base turns on more flags. They are checked by the compiler, which the central gate already runs, so they cost less than lint rules.

## Decision

All six flags from the issue are on in `tsconfig.json`. `tsconfig.test.json` extends it, so the tests get them too. None was rejected.

- **`noImplicitOverride`:** a method that replaces a base class method says `override`, so renaming the base method cannot silently leave a dead copy.
- **`noPropertyAccessFromIndexSignature`:** a name that comes from an index signature (`process.env`, JSON records, AMQP headers) is read with brackets, `env["SERVICE_HOST"]`. A dot is kept for declared properties, so a reader can tell a checked property from a lookup that may be absent.
- **`noUnusedLocals` and `noUnusedParameters`:** dead variables and parameters fail the build. Drop an unused trailing parameter; a shorter function still matches the signature. Name an unused parameter before a used one with a leading `_`. ESLint's `no-unused-vars` still refuses an unused `_` parameter with no used one after it.
- **`verbatimModuleSyntax`:** what an import says is what runs. The compiler requires a `type` modifier on every type-only name. `import type { X }` erases the whole declaration. `import { type X }` removes only the name and still loads the module. The lint rules from ADR-015 (`consistent-type-imports`, `no-import-type-side-effects`) require the first form.
- **`isolatedModules`:** each file can be compiled on its own, as Vitest and other single-file transpilers do. `verbatimModuleSyntax` implies it. It is also listed explicitly, so the single-file checks stay if `verbatimModuleSyntax` is ever turned off, and so the configuration states what Vitest relies on.

## Consequences

- **Only `noPropertyAccessFromIndexSignature` had hits:** 4 in `src/config.ts` (`env.SERVICE_*`) and 18 in tests. They were rewritten to bracket access, which reads the same property. Two imports that mixed a value with an inline `type` name were split into a value import and an `import type`, so they do not emit an empty `{}`. The built service differs from before only in those bracket reads.
- **Each flag refused a sample violation when it was adopted** (in the PR for #48). The guide's example feature compiles under them in a generated service.
