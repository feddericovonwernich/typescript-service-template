import { createServer } from "node:http";
import { once } from "node:events";
import { createApp } from "../src/app.ts";
import { test, expect } from "vitest";
import { startTelemetry } from "../src/telemetry.ts";

test("exports traces and metrics to the configured collector", async () => {
  const paths = [];
  const server = createServer((request, response) => {
    paths.push(request.url);
    request.resume();
    response.writeHead(200, { "content-type": "application/json" });
    response.end("{}");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  const sdk = startTelemetry(
    `http://127.0.0.1:${address.port}`,
    "test-service",
  );
  try {
    const app = createApp(() => Promise.resolve());
    try {
      const response = await app.inject({ method: "GET", url: "/health/live" });
      expect(response.statusCode).toBe(200);
    } finally {
      await app.close();
    }
    await sdk.shutdown();
    expect(paths).toContain("/v1/traces");
    expect(paths).toContain("/v1/metrics");
  } finally {
    await new Promise((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
});
