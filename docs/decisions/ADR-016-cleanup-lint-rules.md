# ADR-016: Strict equality, declared boundaries, property-style methods and strict boolean expressions

- **Status:** Accepted
- **Date:** 2026-12-20
- **Issue:** [#47](https://github.com/fvw-development-center/typescript-service-template/issues/47)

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
  - an optional string: `value === undefined || value === ""`;
  - an optional boolean: `options.flag === true`;
  - an optional number: `count !== undefined && count > 0`;
  - `any`, and values typed `unknown`: `typeof x === "object" && x !== null`.

  The rule's defaults already refuse every nullable primitive and `any` and allow nullable objects. The deliberate choices are `allowString: false` and `allowNumber: false`. The configuration spells out every option so a reader sees them all. `allowNullableObject` stays on: for an object or `undefined`, `if (value)` has only one meaning, and turning it off would add noise without catching anything.

`explicit-module-boundary-types` applies to `src/` only. It keeps a layer's exported functions from changing their return type by accident. The tests' helpers and contracts are not layer boundaries, and their return types follow their fixtures.

The code was rewritten to the same behavior for every valid input, within the limits below:
- `createApp` declares `FastifyInstance`;
- `MessageHandler`, `ConsumerConfig` and `DeliveryServices` use property signatures;
- each truthiness check became the explicit comparison it stood for.

Every comparison matches the old check for all values its type can take, with three limits. In each case the new check is what the code meant:
- **`runOutboxWorker`:** a negative `idleDelayMs` or `maxBackoffMs` used to be passed on to the timer. The worker now refuses a delay that is not a positive, finite number before it starts, so `wait > 0` is exact for every value it accepts. This is the one deliberate behavior change. No caller passed such a value.
- **The publish confirm callback (typed `unknown`):** only `null` or `undefined` now count as success, where any falsy value did before. amqplib passes only `null` or an `Error`.
- **The inbox claim:** `(rowCount ?? 0) > 0` differs from `if (rowCount)` only for a negative count, which pg never returns. A one-row `INSERT … RETURNING` gives 0 or 1.

## Consequences

- **Unit and container tests pass.** The test edits only rewrite conditions and signatures. An existing config test gained an assertion: a missing required URL says "is required" rather than failing later as an invalid URL. A new outbox-worker test covers the refused delays.
- **The mutation score of `src/` moved from 87.94% to 87.6–87.7%.** Splitting `!x` into two comparisons gives Stryker more mutants on the same paths. The new survivors sit where main already left inputs untested, such as `null` entries in management API answers. They are left to the revision of `policy.ts` in #50, not hidden here.
- Agents write conditions that say what they test. A new interface uses property signatures.
