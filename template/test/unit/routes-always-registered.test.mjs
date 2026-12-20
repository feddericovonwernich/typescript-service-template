import { expect, test } from "vitest";
import { createApp } from "../../src/app.ts";

// The quality gate generates the OpenAPI description from createApp with only
// a readiness check, and compares it with the base branch (ADR-013). A route
// registered only when its use case is wired would be missing from both, so
// its breaking changes would go unchecked. This compares that app with one
// where every use case the routes ask for is wired.
const everyUseCase = new Proxy(
  {},
  {
    has: () => true,
    get: (_target, name) =>
      typeof name === "string"
        ? async () => {
            throw new Error(`${name} is a stub`);
          }
        : undefined,
  },
);

async function described(app) {
  try {
    await app.ready();
    const routes = app.printRoutes({ commonPrefix: false });
    return { routes, paths: app.swagger().paths };
  } finally {
    await app.close();
  }
}

test("every route is registered whether or not its use cases are wired", async () => {
  const ready = async () => undefined;
  const unwired = await described(createApp(ready));
  const wired = await described(createApp(ready, everyUseCase));
  expect(unwired.paths).toEqual(wired.paths);
  expect(unwired.routes).toBe(wired.routes);
  expect(Object.keys(unwired.paths)).toContain("/health/ready");
});
