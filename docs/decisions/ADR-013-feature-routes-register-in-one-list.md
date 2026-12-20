# ADR-013: Feature routes register through one list that createApp always reads

- **Status:** Accepted
- **Date:** 2026-12-20
- **Issue:** [#42](https://github.com/feddericovonwernich/typescript-service-template/issues/42)

## Context

`createApp(checkReadiness)` in `template/src/app.ts` served only the health routes and had no place for a feature's routes. The first-feature guide (#39) therefore had every service edit `createApp`'s body to add a use-case argument and register its routes.

The edit has a trap. The central quality gate (service-workflows `scripts/typescript-openapi.mjs`) builds the OpenAPI description by calling `createApp` with only a readiness check, for both the proposed and the base revision, and fails on a breaking change. A route registered only when its use case is wired is missing from both descriptions, so its breaking changes pass unchecked. Only prose in DESIGN.md and the guide warned about this.

## Options

1. **One list of route factories in `src/adapters/inbound/http/routes.ts`.** The module holds the use-case type, an `unwired` default whose functions reject, and `featureRoutes`, which `createApp` registers in full. A generic unit test compares the routes of `createApp(readiness)` with those of an app where every use case is wired.
2. **Route modules discovered from a folder.** No list to edit, but loading by file name hides the dependency from the type checker and the architecture rules, and the gate's generator would have to load them the same way.
3. **Keep editing `createApp`, with a stronger test.** It fixes nothing about where routes go, and each service would write its own version of the test.

## Decision

Option 1.

- `createApp(checkReadiness, useCases = unwired)` registers the health routes, then every entry of `featureRoutes`, passing the use cases. It no longer changes when a feature is added.
- A feature edits only `routes.ts`: it adds its use cases to `UseCases`, a rejecting default to `unwired` (so an unwired route answers 500), and its route factory to `featureRoutes`. `src/startup.ts` passes the wired use cases.
- `UseCases` ships as `object`, since the strict ESLint rules refuse an empty interface. The first feature replaces it with an interface.
- `template/test/unit/routes-always-registered.test.mjs` builds the app twice: once unwired, and once with a Proxy that answers every use-case name (for both property reads and `in`) with a stub. It requires the same OpenAPI paths and the same Fastify route tree. It was checked against three conditional registrations: by a property being defined, by `in`, and by comparing with `unwired`. It failed on each.

## Consequences

- A route that depends on wiring fails a fast test in every generated service, before the gate's breaking-change check could miss it.
- The test cannot see a route chosen by something other than the use cases, such as an environment variable. Routes must not depend on configuration either; the guide says to register them always.
- `test/unit/http-app.test.mjs` still lists the exact OpenAPI paths, so a new route is added there too, as the guide says.
