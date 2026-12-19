import { metrics, trace } from "@opentelemetry/api";
import { beforeAll, beforeEach, expect, test } from "vitest";
import { createApp } from "../../src/app.ts";

const spans = [];
const counts = [];
beforeAll(() => {
  trace.setGlobalTracerProvider({
    getTracer: (tracer) => ({
      startSpan(name) {
        const span = {
          tracer,
          name,
          attributes: {},
          ended: 0,
          setAttribute(key, value) {
            span.attributes[key] = value;
            return span;
          },
          end() {
            span.ended += 1;
          },
        };
        spans.push(span);
        return span;
      },
    }),
  });
  metrics.setGlobalMeterProvider({
    getMeter: (meter) => ({
      createCounter: (counter) => ({
        add: (value, attributes) =>
          counts.push({ meter, counter, value, attributes }),
      }),
    }),
  });
});
beforeEach(() => {
  spans.length = 0;
  counts.length = 0;
});
const summary = (span) => ({
  tracer: span.tracer,
  name: span.name,
  attributes: span.attributes,
  ended: span.ended,
});

test("each request gets one span and one counted response", async () => {
  let ready = true;
  const app = createApp(async () => {
    if (!ready) throw new Error("database-secret");
  });
  try {
    expect(
      (await app.inject({ method: "GET", url: "/health/live" })).json(),
    ).toEqual({
      status: "ok",
    });
    const ok = await app.inject({ method: "GET", url: "/health/ready" });
    expect([ok.statusCode, ok.json()]).toEqual([200, { status: "ok" }]);
    ready = false;
    const down = await app.inject({ method: "GET", url: "/health/ready" });
    expect([down.statusCode, down.json()]).toEqual([
      503,
      { status: "not_ready" },
    ]);
    expect(down.body).not.toContain("secret");
    expect(
      (await app.inject({ method: "POST", url: "/health/live" })).statusCode,
    ).toBe(404);
  } finally {
    await app.close();
  }
  expect(spans.map(summary)).toEqual(
    [
      ["GET", 200],
      ["GET", 200],
      ["GET", 503],
      ["POST", 404],
    ].map(([method, status]) => ({
      tracer: "service-http",
      name: `${method} request`,
      attributes: { "http.response.status_code": status },
      ended: 1,
    })),
  );
  expect(counts).toEqual(
    [200, 200, 503, 404].map((status) => ({
      meter: "service-http",
      counter: "http.server.requests",
      value: 1,
      attributes: { "http.response.status_code": status },
    })),
  );
});

test("the OpenAPI document describes both health endpoints", async () => {
  const app = createApp(async () => {});
  try {
    await app.ready();
    const document = app.swagger();
    expect(document.info).toEqual({ title: "Service API", version: "1.0.0" });
    const schema = (path, status) =>
      document.paths[path].get.responses[status].content["application/json"]
        .schema;
    const status = (value) => ({
      type: "object",
      required: ["status"],
      // @fastify/swagger writes the route's const as a one-value enum.
      properties: { status: { type: "string", enum: [value] } },
    });
    expect(schema("/health/live", "200")).toEqual(status("ok"));
    expect(schema("/health/ready", "200")).toEqual(status("ok"));
    expect(schema("/health/ready", "503")).toEqual(status("not_ready"));
    expect(Object.keys(document.paths).sort()).toEqual([
      "/health/live",
      "/health/ready",
    ]);
  } finally {
    await app.close();
  }
});
