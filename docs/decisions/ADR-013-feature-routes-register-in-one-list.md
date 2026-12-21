# ADR-013: Feature routes register through one list that createApp always reads

- **Status:** Accepted
- **Date:** 2026-12-20
- **Issue:** [#42](https://github.com/fvw-development-center/typescript-service-template/issues/42)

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
- A feature registers its routes only in `routes.ts`: it adds its use cases to `UseCases`, a rejecting default to `unwired` (so an unwired route answers 500), and its route factory to `featureRoutes`. `src/startup.ts` passes the wired use cases.
- `UseCases` ships as `object`, since the strict ESLint rules refuse an empty interface. The first feature replaces it with an interface.
- `unwired` and `featureRoutes` are frozen and typed read-only, so the composition root cannot add a route or replace a top-level use case in place. The freeze is shallow: a nested group stays writable unless the feature freezes it too. No route escapes through that, since the gate never runs `startup.ts` and the invariance test still compares the routes. Each entry of `unwired` is a rejecting function or a group of them. `null`, `undefined` or a flag would read the same in both apps of the test below, so the test refuses them.
- `template/test/unit/routes-always-registered.test.mjs` builds the app twice, each from freshly loaded modules, as the gate and the service run in separate processes, so a route module's cached state cannot carry over. It requires the same OpenAPI paths and the same Fastify route tree. One app is unwired. The other gets `wiredLike(unwired)` from `template/test/support/wiring.mjs`, which works like this:
  - It mirrors `unwired`, with a distinct rejecting stub for each declared use case and plain objects for nested groups, so spreading, `Object.keys` and nested reads see wired use cases.
  - Any property that nothing declares, at any depth, is also a callable stub, and `in` always answers yes.
- `template/test/unit/wiring-fixture.test.mjs` checks that comparison against routes registered when:
  - a use case is defined;
  - a use case is `in` the use cases;
  - the use cases are not the `unwired` object;
  - a declared use case differs after spreading;
  - a declared nested use case differs;
  - an undeclared nested use case is a function.

  Each case must make the two apps differ, and an unconditional route must not. Review of this change found the spread and nested cases; the first version, a top-level Proxy, missed them. It also found the cached-plugin, `null`-default and pushed-route cases, which the fresh modules, the leaf check and the frozen lists now cover.
- The `routes-only-in-feature-list` guard refuses a route method called on `app` in `src/startup.ts` and `src/main.ts`, including `app?.`, `app!.` and typed calls such as `app.post<…>(`. Routes added there would depend on wiring by construction. The match is lexical, so a comment that names such a call is refused too.

## Consequences

- In every generated service, a feature route inside `createApp` that depends on wiring in one of the ways above fails a fast test before the gate's breaking-change check could miss it.
- What is still not caught, and is left to review:
  - a route chosen by something other than the use cases, such as an environment variable (routes must not depend on configuration either);
  - a condition the stubs cannot answer as wired code would, such as comparing a use case with one specific function;
  - a route added outside `createApp` that the guard's lexical match misses: through another variable name (`const server = app`), with bracket access (`app["get"]`), or in another module the composition root calls.
- `test/unit/http-app.test.mjs` still lists the exact OpenAPI paths, so a new route is added there too, as the guide says.
