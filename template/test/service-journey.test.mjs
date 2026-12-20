import { createServer } from "node:net";
import { once } from "node:events";
import { PostgreSqlContainer } from "@testcontainers/postgresql";
import { RabbitMQContainer } from "@testcontainers/rabbitmq";
import { connect } from "amqplib";
import pg from "pg";
import { test, expect, vi } from "vitest";
import { loadConfig } from "../src/config.ts";
import { runService } from "../src/startup.ts";
import {
  publishConfirmed,
  publishEvent,
  UnroutableMessage,
} from "../src/adapters/outbound/rabbitmq/messaging.ts";

test("a running service migrates, reports readiness, and delivers an outbox event", async () => {
  const stop = new AbortController();
  let postgres;
  let rabbit;
  let connection;
  let channel;
  let pool;
  let running;
  let failure;
  try {
    postgres = await new PostgreSqlContainer("postgres:17.2-alpine").start();
    rabbit = await new RabbitMQContainer("rabbitmq:4.1.0-management-alpine")
      .withEnvironment({
        RABBITMQ_DEFAULT_USER: "journey",
        RABBITMQ_DEFAULT_PASS: "test-password",
      })
      .start();
    const amqpUrl = new URL(rabbit.getAmqpUrl());
    amqpUrl.username = "journey";
    amqpUrl.password = "test-password";
    connection = await connect(amqpUrl.toString());
    channel = await connection.createConfirmChannel();
    pool = new pg.Pool({ connectionString: postgres.getConnectionUri() });
    const listener = createServer();
    listener.listen(0, "127.0.0.1");
    await once(listener, "listening");
    const port = listener.address().port;
    const closed = Promise.withResolvers();
    listener.close((error) =>
      error ? closed.reject(error) : closed.resolve(),
    );
    await closed.promise;
    const policy = await rabbit.exec([
      "rabbitmqctl",
      "set_policy",
      "safe-retry",
      "^service\\..*\\.messages\\.retry$",
      '{"dead-letter-strategy":"at-least-once","overflow":"reject-publish","dead-letter-exchange":""}',
      "--apply-to",
      "quorum_queues",
    ]);
    expect(policy.exitCode).toBe(0);
    const config = loadConfig({
      SERVICE_HOST: "127.0.0.1",
      SERVICE_PORT: String(port),
      SERVICE_IDENTITY: "inventory",
      SERVICE_EVENT_BINDINGS: "billing.confirmed",
      SERVICE_DATABASE_URL: postgres.getConnectionUri(),
      SERVICE_RABBITMQ_URL: amqpUrl.toString(),
      SERVICE_RABBITMQ_MANAGEMENT_URL: `http://journey:test-password@${rabbit.getHost()}:${rabbit.getMappedPort(15672)}`,
      SERVICE_OTLP_ENDPOINT: "http://127.0.0.1:4318",
    });
    const otherBroker = await new RabbitMQContainer(
      "rabbitmq:4.1.0-management-alpine",
    )
      .withEnvironment({
        RABBITMQ_DEFAULT_USER: "journey",
        RABBITMQ_DEFAULT_PASS: "test-password",
      })
      .start();
    try {
      const wrongManagement = `http://journey:test-password@${otherBroker.getHost()}:${otherBroker.getMappedPort(15672)}`;
      await expect(
        runService(
          { ...config, rabbitmqManagementUrl: wrongManagement },
          AbortSignal.timeout(30_000),
        ),
      ).rejects.toThrow(/connection identity/);
      const management = `http://${rabbit.getHost()}:${rabbit.getMappedPort(15672)}`;
      for (const resource of [
        "/api/exchanges/%2F/service.events",
        "/api/queues/%2F/service.inventory.messages",
      ]) {
        const response = await fetch(`${management}${resource}`, {
          headers: {
            authorization: `Basic ${Buffer.from("journey:test-password").toString("base64")}`,
          },
        });
        expect(response.status).toBe(404);
      }
    } finally {
      await otherBroker.stop();
    }
    await channel.assertExchange("service.events", "topic", { durable: true });
    await channel.assertQueue("service.billing.messages", { durable: true });
    const consumer = {
      bindUnitOfWork: (client) => ({
        record: (id) =>
          client.query("INSERT INTO journey_effects (id) VALUES ($1)", [id]),
      }),
      handler: {
        handle: async (event, unit) => {
          if (event.id === "doomed") throw new Error("handler failed");
          await unit.record(event.id);
        },
      },
    };
    const warnings = vi.spyOn(console, "error");
    running = runService(config, stop.signal, consumer).catch((error) => {
      failure = error;
    });
    await vi.waitFor(
      async () => {
        if (failure) throw failure;
        const response = await fetch(`http://127.0.0.1:${port}/health/ready`);
        expect(response.status).toBe(200);
      },
      { timeout: 20_000, interval: 100 },
    );
    await pool.query("CREATE TABLE journey_effects (id text PRIMARY KEY)");
    const inbound = {
      id: "incoming-1",
      type: "billing.confirmed",
      payload: Buffer.from([128, 0, 255]),
    };
    await publishEvent(channel, inbound);
    await vi.waitFor(
      async () => {
        const result = await pool.query(
          "SELECT id FROM journey_effects WHERE id = $1",
          [inbound.id],
        );
        expect(result.rows).toEqual([{ id: inbound.id }]);
      },
      { timeout: 10_000, interval: 100 },
    );
    await publishEvent(channel, inbound);
    await pool.query(
      "INSERT INTO message_outbox (id, event_type, payload) VALUES ($1, $2, $3)",
      ["journey-1", "order.created", Buffer.from([255, 0, 128])],
    );
    // Nothing subscribes to order.created yet: the event waits in the outbox
    // and the service keeps serving (ADR-012) until a queue is bound.
    await vi.waitFor(
      () => {
        if (failure) throw failure;
        expect(warnings.mock.calls.flat().join("\n")).toContain(
          'Outbox event journey-1 is waiting: RabbitMQ returned an unroutable message: no queue is bound to routing key "order.created" on exchange "service.events"',
        );
      },
      { timeout: 10_000, interval: 100 },
    );
    const ready = await fetch(`http://127.0.0.1:${port}/health/ready`);
    expect(ready.status).toBe(200);
    const waiting = await pool.query(
      "SELECT sent_at FROM message_outbox WHERE id = $1",
      ["journey-1"],
    );
    expect(waiting.rows).toEqual([{ sent_at: null }]);
    await channel.bindQueue(
      "service.billing.messages",
      "service.events",
      "order.created",
    );
    let message;
    await vi.waitFor(
      async () => {
        if (failure) throw failure;
        message = await channel.get("service.billing.messages", {
          noAck: false,
        });
        expect(message).toBeTruthy();
      },
      { timeout: 20_000, interval: 100 },
    );
    expect(message.properties.messageId).toBe("journey-1");
    expect(message.properties.type).toBe("order.created");
    expect(message.content).toEqual(Buffer.from([255, 0, 128]));
    channel.ack(message);
    await vi.waitFor(async () => {
      const result = await pool.query(
        "SELECT sent_at FROM message_outbox WHERE id = $1",
        ["journey-1"],
      );
      expect(result.rows[0].sent_at).not.toBeNull();
    });
    const inbox = await pool.query(
      "SELECT to_regclass('public.message_inbox') AS name",
    );
    expect(inbox.rows[0].name).toBe("message_inbox");
    await vi.waitFor(async () => {
      const queue = await channel.checkQueue("service.inventory.messages");
      expect(queue.messageCount).toBe(0);
      const effects = await pool.query("SELECT id FROM journey_effects");
      expect(effects.rows).toEqual([{ id: "incoming-1" }]);
    });
    // A handler failure whose dead-letter queue is gone stops the service with
    // the unroutable queue named, not a cleanup error (ADR-012).
    await channel.deleteQueue("service.inventory.messages.dead");
    await publishConfirmed(
      channel,
      "service.events",
      "billing.confirmed",
      Buffer.from([1]),
      {
        messageId: "doomed",
        type: "billing.confirmed",
        headers: { "x-service-retry-count": 3 },
      },
    );
    await running;
    expect(failure).toBeInstanceOf(UnroutableMessage);
    expect(failure.message).toBe(
      'RabbitMQ returned an unroutable message: no queue is bound to routing key "service.inventory.messages.dead" on the default exchange',
    );
    failure = undefined;
  } finally {
    stop.abort();
    if (running) await running;
    const cleanup = [];
    if (channel) cleanup.push(() => channel.close());
    if (connection) cleanup.push(() => connection.close());
    if (pool) cleanup.push(() => pool.end());
    if (rabbit) cleanup.push(() => rabbit.stop());
    if (postgres) cleanup.push(() => postgres.stop());
    const errors = [];
    for (const close of cleanup) {
      try {
        await close();
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length) throw new AggregateError(errors, "Test cleanup failed");
  }
  if (failure) throw failure;
}, 180_000);
