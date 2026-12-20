import assert from "node:assert/strict";
import { beforeEach, expect, test, vi } from "vitest";
import type { FastifyPluginCallback } from "fastify";
import {
  describedRoutes,
  mockedUseCases,
  wiredLike,
} from "../support/wiring.ts";

// What the probes below read of the use cases.
interface Probed {
  probe?: unknown;
  orders?: { place?: unknown };
}
type Registers = (useCases: Probed) => boolean;

// Each case is a feature whose route depends on wiring in a different way.
// The invariance test must see a difference for every one of them, and none
// for a route registered unconditionally.
const routes = vi.hoisted(() => {
  const unwired: Probed = {};
  const featureRoutes: ((useCases: Probed) => FastifyPluginCallback)[] = [];
  return { unwired, featureRoutes };
});
vi.mock("../../src/adapters/inbound/http/routes.ts", () => routes);
const { createApp } = await import("../../src/app.ts");

const reject = () => Promise.reject(new Error("not wired"));
const probe =
  (registers: Registers) =>
  (useCases: Probed): FastifyPluginCallback =>
  (app, _options, done) => {
    if (registers(useCases)) app.get("/probe", async () => "x");
    done();
  };
beforeEach(() => {
  for (const key of Object.keys(routes.unwired))
    Reflect.deleteProperty(routes.unwired, key);
  routes.featureRoutes.length = 0;
});

async function differs(unwired: Probed, registers: Registers) {
  Object.assign(routes.unwired, unwired);
  routes.featureRoutes.push(probe(registers));
  const ready = async () => undefined;
  const alone = await describedRoutes(createApp(ready));
  const wired = await describedRoutes(
    createApp(ready, mockedUseCases(wiredLike(unwired))),
  );
  return alone.routes !== wired.routes;
}

test.each<[string, Probed, Registers]>([
  ["a property is defined", {}, (u) => u.probe !== undefined],
  ["a property is in", {}, (u) => "probe" in u],
  ["it is not the unwired object", {}, (u) => u !== routes.unwired],
  [
    "a declared use case differs once spread",
    { probe: reject },
    (u) => ({ ...routes.unwired, ...u }).probe !== routes.unwired.probe,
  ],
  [
    "a declared nested use case differs",
    { orders: { place: reject } },
    (u) =>
      typeof u.orders?.place === "function" &&
      u.orders.place !== routes.unwired.orders?.place,
  ],
  [
    "an undeclared nested use case is a function",
    {},
    (u) => typeof u.orders?.place === "function",
  ],
])(
  "a route registered when %s is caught",
  async (_case, unwired, registers) => {
    expect(await differs(unwired, registers)).toBe(true);
  },
);

test("a route registered unconditionally is not reported", async () => {
  expect(await differs({ probe: reject }, () => true)).toBe(false);
});

test("stubs reject, and none looks like a promise", async () => {
  const wired = wiredLike({ orders: { place: reject } });
  await expect(wired.orders.place()).rejects.toThrow(
    "useCases.orders.place is a stub",
  );
  await expect(wired["other"]?.["deep"]?.()).rejects.toThrow(
    "useCases.other.deep is a stub",
  );
  expect(wired["then"]).toBeUndefined();
  assert(wired["other"]);
  expect(wired["other"]["then"]).toBeUndefined();
  expect(Object.keys(wired)).toEqual(["orders"]);
  for (const leaf of [null, undefined, false, 3]) {
    expect(() => wiredLike({ orders: { place: leaf } })).toThrow(
      "useCases.orders.place must be a rejecting function or a group of them",
    );
  }
});
