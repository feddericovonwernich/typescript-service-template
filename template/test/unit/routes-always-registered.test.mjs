import { expect, test } from "vitest";
import { createApp } from "../../src/app.ts";
import { unwired } from "../../src/adapters/inbound/http/routes.ts";
import { describedRoutes, wiredLike } from "../support/wiring.mjs";

// The quality gate generates the OpenAPI description from createApp with only
// a readiness check, and compares it with the base branch (ADR-013). A route
// registered only when its use case is wired would be missing from both, so
// its breaking changes would go unchecked. This compares that app with one
// where every use case is wired. test/unit/wiring-fixture.test.mjs checks that
// this comparison catches the ways a route can depend on wiring.
test("every route is registered whether or not its use cases are wired", async () => {
  const ready = async () => undefined;
  const alone = await describedRoutes(createApp(ready));
  const wired = await describedRoutes(createApp(ready, wiredLike(unwired)));
  expect(alone.paths).toEqual(wired.paths);
  expect(alone.routes).toBe(wired.routes);
  expect(Object.keys(alone.paths)).toContain("/health/ready");
});
