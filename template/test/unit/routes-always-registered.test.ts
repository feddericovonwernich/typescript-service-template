import { expect, test, vi } from "vitest";
import { describedRoutes, wiredLike } from "../support/wiring.ts";

// The quality gate generates the OpenAPI description from createApp with only
// a readiness check, and compares it with the base branch (ADR-013). A route
// registered only when its use case is wired would be missing from both, so
// its breaking changes would go unchecked. This compares that app with one
// where every use case is wired. test/unit/wiring-fixture.test.ts checks that
// this comparison catches the ways a route can depend on wiring.
//
// The gate and the service run in separate processes, so each app is built
// from freshly loaded modules: state a route module keeps, such as a cached
// plugin, cannot carry over from one app to the other.
async function app(wire: boolean) {
  vi.resetModules();
  const { createApp } = await import("../../src/app.ts");
  const { unwired } = await import("../../src/adapters/inbound/http/routes.ts");
  const ready = async () => undefined;
  return describedRoutes(
    wire ? createApp(ready, wiredLike(unwired)) : createApp(ready),
  );
}

test("every route is registered whether or not its use cases are wired", async () => {
  const alone = await app(false);
  const wired = await app(true);
  expect(alone.paths).toEqual(wired.paths);
  expect(alone.routes).toBe(wired.routes);
  expect(Object.keys(alone.paths ?? {})).toContain("/health/ready");
});

test("the route lists cannot be changed at startup", async () => {
  const routes = await import("../../src/adapters/inbound/http/routes.ts");
  expect(Object.isFrozen(routes.featureRoutes)).toBe(true);
  expect(Object.isFrozen(routes.unwired)).toBe(true);
});
