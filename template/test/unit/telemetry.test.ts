import { createServer } from "node:http";
import { once } from "node:events";
import { createApp } from "../../src/app.ts";
import type { NodeSDK } from "@opentelemetry/sdk-node";
import { test, expect } from "vitest";
import { startTelemetry } from "../../src/telemetry.ts";

test("exports traces and metrics to the configured collector", async () => {
  const paths: (string | undefined)[] = [];
  const server = createServer((request, response) => {
    paths.push(request.url);
    request.resume();
    response.writeHead(200, { "content-type": "application/json" });
    response.end("{}");
  });
  let sdk: NodeSDK | undefined;
  let stopped = false;
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (typeof address !== "object" || address === null)
      throw new Error("the collector is not listening on a TCP port");
    sdk = startTelemetry(
      `http://127.0.0.1:${String(address.port)}/otel`,
      "test-service",
    );
    const app = createApp(() => Promise.resolve());
    try {
      const response = await app.inject({ method: "GET", url: "/health/live" });
      expect(response.statusCode).toBe(200);
    } finally {
      await app.close();
    }
    await sdk.shutdown();
    stopped = true;
    // A collector path prefix is kept: the exporters append to it.
    expect(paths).toContain("/otel/v1/traces");
    expect(paths).toContain("/otel/v1/metrics");
  } finally {
    try {
      // A failed run must not leave the SDK exporting in the background.
      if (!stopped && sdk) await sdk.shutdown();
    } catch {
      // The test has already failed; closing the collector matters more.
    } finally {
      if (server.listening) {
        await new Promise<void>((resolve, reject) => {
          server.close((error) => {
            if (error) reject(error);
            else resolve();
          });
        });
      }
    }
  }
});
