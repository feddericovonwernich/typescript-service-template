import { test, expect } from "vitest";
import { RabbitMQContainer } from "@testcontainers/rabbitmq";
import { randomUUID } from "node:crypto";
import amqp, { type GetMessage } from "amqplib";
import {
  declareTopology,
  publishConfirmed,
  publishEvent,
} from "../src/adapters/outbound/rabbitmq/messaging.ts";
import {
  type DeliveryServices,
  consume,
  processDelivery,
  redriveOne,
} from "../src/adapters/inbound/messaging/consumer.ts";
import {
  verifyBindings,
  verifyBrokerIdentity,
  verifyNoExtraBindings,
  verifyRetryPolicy,
} from "../src/adapters/inbound/messaging/policy.ts";
import { HandlerFailure } from "../src/application/messaging/ports.ts";
import {
  headersOf,
  isRecord,
  setRetryPolicy,
  take,
} from "./support/rabbitmq.ts";

const authorization = `Basic ${Buffer.from("messaging:test-password").toString("base64")}`;

test("routing, policy, retry and redrive preserve event bytes", async () => {
  const rabbit = await new RabbitMQContainer("rabbitmq:4.1.0-management-alpine")
    .withEnvironment({
      RABBITMQ_DEFAULT_USER: "messaging",
      RABBITMQ_DEFAULT_PASS: "test-password",
    })
    .start();
  const amqpUrl = new URL(rabbit.getAmqpUrl());
  amqpUrl.username = "messaging";
  amqpUrl.password = "test-password";
  const connectionName = randomUUID();
  const connection = await amqp.connect(amqpUrl.toString(), {
    clientProperties: { connection_name: connectionName },
  });
  const channel = await connection.createConfirmChannel();
  const management = `http://messaging:test-password@${rabbit.getHost()}:${String(rabbit.getMappedPort(15672))}`;
  try {
    const healthUrl = new URL("/api/overview", management);
    healthUrl.username = "";
    healthUrl.password = "";
    const health = await fetch(healthUrl, {
      headers: { authorization },
    });
    expect(health.status).toBe(200);
    await verifyBrokerIdentity(management, connectionName, "/");
    await expect(
      verifyBrokerIdentity(management, connectionName, "/wrong"),
    ).rejects.toThrow("connection identity");
    const otherBroker = await new RabbitMQContainer(
      "rabbitmq:4.1.0-management-alpine",
    )
      .withEnvironment({
        RABBITMQ_DEFAULT_USER: "messaging",
        RABBITMQ_DEFAULT_PASS: "test-password",
      })
      .start();
    try {
      const otherManagement = `http://messaging:test-password@${otherBroker.getHost()}:${String(otherBroker.getMappedPort(15672))}`;
      await expect(
        verifyBrokerIdentity(otherManagement, connectionName, "/"),
      ).rejects.toThrow("connection identity");
    } finally {
      await otherBroker.stop();
    }
    const preflight = (identity: string, bindings: string[]) => async () => {
      await verifyBrokerIdentity(management, connectionName, "/");
      await verifyNoExtraBindings(management, "/", identity, bindings);
    };
    await expect(
      declareTopology(
        channel,
        "inventory",
        ["order.\0created"],
        preflight("inventory", ["order.\0created"]),
      ),
    ).rejects.toThrow("Invalid topic binding");
    await declareTopology(
      channel,
      "inventory",
      ["order.created"],
      preflight("inventory", ["order.created"]),
      100,
    );
    await declareTopology(
      channel,
      "billing",
      ["order.*"],
      preflight("billing", ["order.*"]),
      100,
    );
    await verifyBindings(management, "/", "inventory", ["order.created"]);
    await expect(
      declareTopology(
        channel,
        "inventory",
        ["brand.new"],
        preflight("inventory", ["brand.new"]),
        100,
      ),
    ).rejects.toThrow("reconcile");
    await expect(
      publishEvent(channel, {
        id: "unwanted",
        type: "brand.new",
        payload: Buffer.from([1]),
      }),
    ).rejects.toThrow('no queue is bound to routing key "brand.new"');
    await channel.bindQueue(
      "service.inventory.messages",
      "service.events",
      "legacy.event",
    );
    await expect(
      verifyBindings(management, "/", "inventory", ["order.created"]),
    ).rejects.toThrow("reconcile");
    await channel.unbindQueue(
      "service.inventory.messages",
      "service.events",
      "legacy.event",
    );
    await channel.bindQueue(
      "service.inventory.messages",
      "service.events",
      "order.created",
      { unexpected: "value" },
    );
    await expect(
      verifyBindings(management, "/", "inventory", ["order.created"]),
    ).rejects.toThrow("reconcile");
    await channel.unbindQueue(
      "service.inventory.messages",
      "service.events",
      "order.created",
      { unexpected: "value" },
    );
    await expect(
      verifyRetryPolicy(management, "/", "inventory"),
    ).rejects.toThrow("policy verification");
    const result = await setRetryPolicy(rabbit, "at-least-once");
    expect(result.exitCode).toBe(0);
    await verifyRetryPolicy(management, "/", "inventory");
    const event = {
      id: "id-1",
      type: "order.created",
      payload: Buffer.from([255, 0, 128]),
    };
    await publishEvent(channel, event);
    const original = await take(channel, "service.inventory.messages");
    const other = await take(channel, "service.billing.messages");
    expect(other.content).toEqual(event.payload);
    channel.ack(other);
    const publish: DeliveryServices["publish"] = (...args) =>
      publishConfirmed(channel, ...args);
    const verifySafety = async () => {
      await verifyBrokerIdentity(management, connectionName, "/");
      await verifyRetryPolicy(management, "/", "inventory");
    };
    const services: DeliveryServices = {
      handle: async () => {
        throw new HandlerFailure(new Error("failure"));
      },
      reportFailure: () => undefined,
      publish,
    };
    await processDelivery(
      channel,
      original,
      "inventory",
      1,
      services,
      verifySafety,
    );
    let retried: GetMessage | false = false;
    for (let i = 0; i < 30 && retried === false; i++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      retried = await channel.get("service.inventory.messages", {
        noAck: false,
      });
    }
    if (retried === false) throw new Error("the retry never came back");
    expect(retried.content).toEqual(event.payload);
    expect(retried.properties.messageId).toBe(event.id);
    expect(retried.properties.type).toBe(event.type);
    expect(headersOf(retried)["x-service-retry-count"]).toBe(1);
    await processDelivery(
      channel,
      retried,
      "inventory",
      1,
      services,
      verifySafety,
    );
    expect(await redriveOne(channel, "inventory", publish)).toBe(true);
    const redriven = await take(channel, "service.inventory.messages");
    expect(redriven.content).toEqual(event.payload);
    expect(headersOf(redriven)["x-service-retry-count"]).toBeUndefined();
    channel.ack(redriven);
    await publishConfirmed(
      channel,
      "",
      "service.inventory.messages",
      event.payload,
      {
        messageId: "expires-on-primary",
        type: event.type,
        expiration: "200",
        headers: { trace: "retained" },
      },
    );
    const expiring = await take(channel, "service.inventory.messages");
    await processDelivery(
      channel,
      expiring,
      "inventory",
      0,
      services,
      verifySafety,
    );
    await new Promise((resolve) => setTimeout(resolve, 400));
    const retained = await take(channel, "service.inventory.messages.dead");
    expect(retained.content).toEqual(event.payload);
    expect(retained.properties.messageId).toBe("expires-on-primary");
    expect(retained.properties.type).toBe(event.type);
    expect(headersOf(retained)["trace"]).toBe("retained");
    expect(retained.properties.expiration).toBeUndefined();
    channel.ack(retained);
    await publishConfirmed(
      channel,
      "",
      "service.inventory.messages",
      event.payload,
      {
        messageId: event.id,
        type: event.type,
        headers: { "x-service-retry-count": "bad", trace: "kept" },
      },
    );
    const malformed = await take(channel, "service.inventory.messages");
    await expect(
      processDelivery(
        channel,
        malformed,
        "inventory",
        1,
        {
          ...services,
          publish: async () => {
            throw new Error("publish failed");
          },
        },
        verifySafety,
      ),
    ).rejects.toThrow("publish failed");
    channel.nack(malformed, false, true);
    const recovered = await take(channel, "service.inventory.messages");
    await processDelivery(
      channel,
      recovered,
      "inventory",
      1,
      services,
      verifySafety,
    );
    expect(await redriveOne(channel, "inventory", publish)).toBe(true);
    const quarantined = await take(channel, "service.inventory.messages");
    expect(headersOf(quarantined)["trace"]).toBe("kept");
    expect(headersOf(quarantined)["x-service-retry-count"]).toBeUndefined();
    channel.ack(quarantined);
    const firstStarted = Promise.withResolvers<undefined>();
    const releaseFirst = Promise.withResolvers<undefined>();
    const secondStarted = Promise.withResolvers<undefined>();
    let handled = 0;
    let consumerError: unknown;
    const consumerTag = await consume(channel, {
      identity: "inventory",
      vhost: "/",
      managementUrl: management,
      connectionName,
      bindings: ["order.created"],
      maxRetries: 1,
      services: {
        publish,
        reportFailure: () => undefined,
        handle: async () => {
          handled++;
          if (handled === 1) {
            firstStarted.resolve(undefined);
            await releaseFirst.promise;
          } else secondStarted.resolve(undefined);
        },
      },
      onError: (error) => {
        consumerError = error;
      },
    });
    try {
      await publishEvent(channel, { ...event, id: "prefetch-1" });
      await publishEvent(channel, { ...event, id: "prefetch-2" });
      await firstStarted.promise;
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(handled).toBe(1);
      releaseFirst.resolve(undefined);
      await Promise.race([
        secondStarted.promise,
        new Promise<never>((_, reject) => {
          setTimeout(() => {
            reject(new Error("second delivery timed out"));
          }, 3000);
        }),
      ]);
      expect(consumerError).toBeUndefined();
    } finally {
      releaseFirst.resolve(undefined);
      await channel.cancel(consumerTag);
    }
    await publishConfirmed(
      channel,
      "",
      "service.inventory.messages",
      event.payload,
      { messageId: "policy-change", type: event.type },
    );
    const pending = await take(channel, "service.inventory.messages");
    const downgraded = await setRetryPolicy(rabbit, "at-most-once");
    expect(downgraded.exitCode).toBe(0);
    let observedDowngrade = false;
    for (let i = 0; i < 100 && !observedDowngrade; i++) {
      const response = await fetch(
        new URL("/api/queues/%2F/service.inventory.messages.retry", healthUrl),
        {
          headers: { authorization },
        },
      );
      const details: unknown = await response.json();
      observedDowngrade =
        isRecord(details) &&
        isRecord(details["effective_policy_definition"]) &&
        details["effective_policy_definition"]["dead-letter-strategy"] ===
          "at-most-once";
      if (!observedDowngrade)
        await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect(observedDowngrade).toBe(true);
    await expect(
      processDelivery(channel, pending, "inventory", 1, services, verifySafety),
    ).rejects.toThrow("policy verification");
    channel.nack(pending, false, true);
    const stillPending = await take(channel, "service.inventory.messages");
    expect(stillPending.properties.messageId).toBe("policy-change");
    channel.ack(stillPending);
    await expect(
      publishEvent(channel, { ...event, type: "unbound.topic" }),
    ).rejects.toThrow("unroutable");
  } finally {
    await channel.close();
    await connection.close();
    await rabbit.stop();
  }
}, 120_000);
