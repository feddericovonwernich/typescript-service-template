import type { FastifyPluginCallback } from "fastify";
import { expect, test, vi } from "vitest";

// The use cases the stand-in feature calls.
interface ProbeUseCases {
  probe: () => Promise<string>;
}

// Stands in for a feature: one route that calls the probe use case.
vi.mock("../../src/adapters/inbound/http/routes.ts", () => ({
  unwired: {
    probe: () => Promise.reject(new Error("probe is not wired")),
  },
  featureRoutes: [
    (useCases: ProbeUseCases): FastifyPluginCallback =>
      (routes, _options, done) => {
        routes.get(
          "/probe",
          {
            schema: {
              response: {
                200: {
                  type: "object",
                  required: ["answer"],
                  properties: { answer: { type: "string" } },
                },
              },
            },
          },
          async () => ({ answer: await useCases.probe() }),
        );
        done();
      },
  ],
}));
import { mockedUseCases } from "../support/wiring.ts";
const { createApp } = await import("../../src/app.ts");
const ready = async () => undefined;

test("feature routes are registered and described even when nothing is wired", async () => {
  const app = createApp(ready);
  try {
    await app.ready();
    expect(app.swagger().paths?.["/probe"]?.get).toBeDefined();
    const response = await app.inject({ method: "GET", url: "/probe" });
    expect(response.statusCode).toBe(500);
  } finally {
    await app.close();
  }
});

test("feature routes call the use cases createApp is given", async () => {
  const useCases: ProbeUseCases = { probe: async () => "wired" };
  const app = createApp(ready, mockedUseCases(useCases));
  try {
    const response = await app.inject({ method: "GET", url: "/probe" });
    expect([response.statusCode, response.json()]).toEqual([
      200,
      { answer: "wired" },
    ]);
    const health = await app.inject({ method: "GET", url: "/health/live" });
    expect(health.statusCode).toBe(200);
  } finally {
    await app.close();
  }
});
