# ADR-016: Strict equality, declared boundaries, property-style methods and strict boolean expressions

- **Status:** Accepted
- **Date:** 2026-12-20
- **Issue:** [#47](https://github.com/feddericovonwernich/typescript-service-template/issues/47)

## Context

Four rules fit a template, but the code broke them a few times. Measured on `src/`:
- `eqeqeq`: 1 hit;
- `explicit-module-boundary-types`: 1 hit;
- `method-signature-style`: 5 hits;
- `strict-boolean-expressions`: 14 hits, most in `policy.ts`.

The tests had a few more.

`strict-boolean-expressions` is the strictest. Its options decide which values may still be used as conditions, so they are recorded here.

## Decision

These go in `sharedRules` (ADR-015), for the service code and the tests:

- **`eqeqeq` (`always`):** `== null` is written as two comparisons, `=== null` and `=== undefined`.
- **`method-signature-style` (`property`):** `handle: (event) => Promise<void>`, not `handle(event): Promise<void>`. A method signature checks its parameters bivariantly, so an implementation that accepts less than the interface promises still compiles; a property is checked strictly under `strictFunctionTypes`.
- **`strict-boolean-expressions`:** only booleans and **nullable objects** may be conditions. Every other value is compared explicitly:
  - strings and numbers (`""` and `0` would silently count as false): `value === ""`, `failures.length > 0`;
  - nullable strings, numbers, booleans and enums: `value === undefined || value === ""`;
  - `any`, and values typed `unknown`: `typeof x === "object" && x !== null`.

  `allowNullableObject` stays on. For an object or `undefined`, `if (value)` has only one meaning, and turning it off would add noise without catching anything.

`explicit-module-boundary-types` applies to `src/` only. It keeps a layer's exported functions from changing their return type by accident. The tests' helpers and contracts are not layer boundaries, and their return types follow their fixtures.

The code was rewritten to the same behavior:
- `createApp` declares `FastifyInstance`;
- `MessageHandler`, `ConsumerConfig` and `DeliveryServices` use property signatures;
- each truthiness check became the explicit comparison it stood for.

## Consequences

- Unit and container tests pass unchanged. One test was added: a missing required URL says "is required" rather than failing later as an invalid URL.
- **The mutation score of `src/` moved from 87.94% to 87.6–87.7%.** Splitting `!x` into two comparisons gives Stryker more mutants on the same paths. The new survivors sit where main already left inputs untested, such as `null` entries in management API answers. They are left to the revision of `policy.ts` in #50, not hidden here.
- Agents write conditions that say what they test. A new interface uses property signatures.
