# ADR-015: Stylistic preset and shared lint rules for the service code and the tests

- **Status:** Accepted
- **Date:** 2026-12-20
- **Issue:** [#46](https://github.com/fvw-development-center/typescript-service-template/issues/46)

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
  - `switch-exhaustiveness-check`, where a `default` does **not** count as handling a union's other members (a new event type would fall into it unnoticed), and a switch over a plain string or number needs a `default`;
  - `consistent-type-imports` and `no-import-type-side-effects`;
  - `consistent-type-assertions` with object and array literal assertions refused. It does not refuse `as unknown as`, which tests use only for partial library fakes (ADR-014); the service code has none;
  - `no-shadow`, `default-param-last` and `no-param-reassign`;
  - `prefer-readonly`;
  - `require-array-sort-compare`.
- **Where the rules flagged existing tests, the tests changed, not the rules:**
  - No-op callbacks are written `() => undefined` instead of `() => {}` (`no-empty-function`).
  - Two message fakes now cast only their partial `properties` (typed `Partial<MessageProperties>`) instead of the whole message, so TypeScript checks the rest of the message, and the property names and typed members they give.
  - A shadowing function name was renamed.
  - An index-only interface became a `Record`.
- **`no-import-type-side-effects` is written for `verbatimModuleSyntax`,** which the compiler-flags issue (#48) proposes. Without that flag TypeScript removes such imports itself, so the rule only keeps the style ready for it.

## Consequences

- Each rule refused a sample violation in `src/` when it was adopted (in the PR for #46). The guide's example feature passes the new rules in a generated service.
- A lint error is fixed in the code. Loosening the configuration is the subject of #49.
