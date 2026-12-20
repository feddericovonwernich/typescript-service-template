import {
  metrics,
  trace,
  type MeterProvider,
  type TracerProvider,
} from "@opentelemetry/api";
import { beforeAll, beforeEach, expect, test } from "vitest";
import { createApp } from "../../src/app.ts";

// A span as the fake tracer records it.
interface RecordedSpan {
  tracer: string;
  name: string;
  attributes: Record<string, unknown>;
  ended: number;
  setAttribute: (key: string, value: unknown) => RecordedSpan;
  end: () => void;
}
// One add call on a fake counter.
interface RecordedCount {
  meter: string;
  counter: string;
  value: number;
  attributes: unknown;
}

const spans: RecordedSpan[] = [];
const counts: RecordedCount[] = [];
beforeAll(() => {
  // createApp only starts, annotates and ends spans and adds to counters, so
  // the fake providers implement just that and are cast to the full API types.
  const tracerProvider = {
    getTracer: (tracer: string) => ({
      startSpan(name: string) {
        const span: RecordedSpan = {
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
  };
  trace.setGlobalTracerProvider(tracerProvider as unknown as TracerProvider);
  const meterProvider = {
    getMeter: (meter: string) => ({
      createCounter: (counter: string) => ({
        add: (value: number, attributes: unknown) =>
          counts.push({ meter, counter, value, attributes }),
      }),
    }),
  };
  metrics.setGlobalMeterProvider(meterProvider as unknown as MeterProvider);
});
beforeEach(() => {
  spans.length = 0;
  counts.length = 0;
});
const summary = (span: RecordedSpan) => ({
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
    (
      [
        ["GET", 200],
        ["GET", 200],
        ["GET", 503],
        ["POST", 404],
      ] satisfies [string, number][]
    ).map(([method, status]) => ({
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
  const app = createApp(async () => undefined);
  try {
    await app.ready();
    const document = app.swagger();
    expect(document.info).toEqual({ title: "Service API", version: "1.0.0" });
    const schema = (path: string, status: string) => {
      const response = document.paths?.[path]?.get?.responses[status];
      return response && "content" in response
        ? response.content["application/json"]?.schema
        : undefined;
    };
    const status = (value: string) => ({
      type: "object",
      required: ["status"],
      // @fastify/swagger writes the route's const as a one-value enum.
      properties: { status: { type: "string", enum: [value] } },
    });
    expect(schema("/health/live", "200")).toEqual(status("ok"));
    expect(schema("/health/ready", "200")).toEqual(status("ok"));
    expect(schema("/health/ready", "503")).toEqual(status("not_ready"));
    expect(Object.keys(document.paths ?? {}).sort()).toEqual([
      "/health/live",
      "/health/ready",
    ]);
  } finally {
    await app.close();
  }
});
