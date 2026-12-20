# ADR-015: Stylistic preset and shared lint rules for the service code and the tests

- **Status:** Accepted
- **Date:** 2026-12-20
- **Issue:** [#46](https://github.com/feddericovonwernich/typescript-service-template/issues/46)

## Context

`strictTypeChecked` leaves out rules that catch common mistakes in a service like this one:
- a switch that does not handle a new event type;
- a type-only import kept at runtime;
- `{ ... } as Order` hiding missing fields;
- a shadowed name;
- a reassigned parameter;
- a sort without a comparator.

Measured on `src/` at 1001032, none of them had a hit, so adopting them now costs nothing and stops drift in every generated service. The tests became TypeScript in ADR-014, so the same question applies to them.

## Decision

- **Both `src/` and the tests extend `stylisticTypeChecked`.** It makes agents and services write TypeScript one way.
- **Both also get one shared set of rules (`sharedRules` in `eslint.config.mjs`):**
  - `switch-exhaustiveness-check`, where a `default` counts as handling the rest of a union;
  - `consistent-type-imports` and `no-import-type-side-effects`;
  - `consistent-type-assertions` with `objectLiteralTypeAssertions: "never"`;
  - `no-shadow`, `default-param-last` and `no-param-reassign`;
  - `prefer-readonly`;
  - `require-array-sort-compare`.
- **The tests also turn off `no-empty-function`** from the stylistic preset, because no-op callbacks stand in for ones a test ignores. This is the same reasoning as `require-await` in ADR-014.
- **Where the rules flagged existing tests, the tests changed, not the rules:**
  - Two message fakes now type their partial properties as `Partial<MessageProperties>` and cast only that part, so TypeScript still checks the fields they do give.
  - A shadowing function name was renamed.
  - An index-only interface became a `Record`.
- **`no-import-type-side-effects` assumes `verbatimModuleSyntax`,** which the compiler-flags issue (#48) turns on.

## Consequences

- Each rule refused a sample violation in `src/` when it was adopted (in the PR for #46). The guide's example feature passes the new rules in a generated service.
- A lint error is fixed in the code. Loosening the configuration is the subject of #49.
