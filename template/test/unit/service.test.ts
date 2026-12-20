import { test } from "vitest";
import assert from "node:assert/strict";
import { createApp } from "../../src/app.ts";
import { loadConfig } from "../../src/config.ts";

const env = {
  SERVICE_DATABASE_URL: "postgres://user:secret@localhost/service",
  SERVICE_RABBITMQ_URL: "amqp://user:secret@localhost",
  SERVICE_RABBITMQ_MANAGEMENT_URL: "http://user:secret@localhost:15672",
  SERVICE_OTLP_ENDPOINT: "http://localhost:4318",
  SERVICE_IDENTITY: "orders-api",
};

test("validates service configuration without disclosing values", () => {
  const defaults = loadConfig(env);
  assert.equal(defaults.host, "0.0.0.0");
  assert.equal(defaults.port, 8080);
  assert.equal(defaults.identity, "orders-api");
  assert.deepEqual(defaults.eventBindings, []);
  assert.equal(defaults.rabbitmqVhost, "/");
  assert.equal(
    loadConfig({ ...env, SERVICE_RABBITMQ_URL: "amqp://localhost/%2f" })
      .rabbitmqVhost,
    "/",
  );
  assert.throws(
    () => loadConfig({ ...env, SERVICE_RABBITMQ_URL: "amqp://localhost/" }),
    /empty virtual host/,
  );
  assert.throws(
    () => loadConfig({ ...env, SERVICE_RABBITMQ_URL: "amqp://localhost/%XX" }),
    /invalid virtual host/,
  );
  const configured = loadConfig({
    ...env,
    SERVICE_HOST: "127.0.0.1",
    SERVICE_PORT: "8081",
    SERVICE_EVENT_BINDINGS: "order.created, payment.*",
  });
  assert.equal(configured.host, "127.0.0.1");
  assert.equal(configured.port, 8081);
  assert.deepEqual(configured.eventBindings, ["order.created", "payment.*"]);
  for (const value of ["", "0", "65536", "1.5", "abc-secret", " 80"]) {
    assert.throws(
      () => loadConfig({ ...env, SERVICE_PORT: value }),
      (error) =>
        error instanceof Error &&
        error.message === "SERVICE_PORT must be an integer between 1 and 65535",
    );
  }
  for (const name of [
    "SERVICE_DATABASE_URL",
    "SERVICE_RABBITMQ_URL",
    "SERVICE_RABBITMQ_MANAGEMENT_URL",
    "SERVICE_OTLP_ENDPOINT",
  ]) {
    assert.throws(() => loadConfig({ ...env, [name]: "" }), /required/);
    assert.throws(
      () => loadConfig({ ...env, [name]: undefined }),
      new RegExp(`${name} is required`),
    );
    assert.throws(
      () => loadConfig({ ...env, [name]: "not-a-url-secret" }),
      (error) => error instanceof Error && !error.message.includes("secret"),
    );
  }
  assert.throws(
    () => loadConfig({ ...env, SERVICE_IDENTITY: "../invalid" }),
    /SERVICE_IDENTITY/,
  );
  assert.throws(
    () =>
      loadConfig({ ...env, SERVICE_EVENT_BINDINGS: "order.created,,payment" }),
    /SERVICE_EVENT_BINDINGS/,
  );
  for (const binding of ["bad\0binding", "a".repeat(256)]) {
    assert.throws(
      () => loadConfig({ ...env, SERVICE_EVENT_BINDINGS: binding }),
      /SERVICE_EVENT_BINDINGS/,
    );
  }
  assert.throws(
    () => loadConfig({ ...env, SERVICE_HOST: "" }),
    /SERVICE_HOST must not be empty/,
  );
});

test("liveness responds over HTTP", async () => {
  let ready = true;
  const app = createApp(async () => {
    if (!ready) throw new Error("dependency-secret");
  });
  try {
    await app.listen({ host: "127.0.0.1", port: 0 });
    const address = app.server.address();
    assert.ok(typeof address === "object" && address !== null);
    assert.equal(address.address, "127.0.0.1");
    const response = await fetch(
      `http://127.0.0.1:${String(address.port)}/health/live`,
    );
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { status: "ok" });
    const openapi = app.swagger();
    assert.ok(openapi.paths?.["/health/live"]?.get?.responses["200"]);
    assert.ok(openapi.paths["/health/ready"]?.get?.responses["503"]);
    const readyUrl = `http://127.0.0.1:${String(address.port)}/health/ready`;
    assert.equal((await fetch(readyUrl)).status, 200);
    ready = false;
    const unavailable = await fetch(readyUrl);
    assert.equal(unavailable.status, 503);
    assert.deepEqual(await unavailable.json(), { status: "not_ready" });
  } finally {
    await app.close();
  }
});
