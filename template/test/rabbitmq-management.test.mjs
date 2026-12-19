import { randomUUID } from "node:crypto";
import { RabbitMQContainer } from "@testcontainers/rabbitmq";
import amqp from "amqplib";
import { expect, test } from "vitest";
import { declareTopology } from "../src/adapters/outbound/rabbitmq/messaging.ts";
import { queueNames } from "../src/application/messaging/contract.ts";
import {
  binding,
  connection,
  defaultExchangeBinding,
  paths,
  retryPolicyDefinition,
  retryQueue,
  retryQueueArguments,
  streamQueueFlag,
} from "./contracts/rabbitmq-management.mjs";

// The fakes in test/unit/ answer management API requests from
// test/contracts/rabbitmq-management.mjs. This test asks a real broker the same
// requests and checks that its answers contain those fixtures.
test("a real broker's management API answers what the fakes assume", async () => {
  const rabbit = await new RabbitMQContainer("rabbitmq:4.1.0-management-alpine")
    .withEnvironment({
      RABBITMQ_DEFAULT_USER: "parity",
      RABBITMQ_DEFAULT_PASS: "test-password",
    })
    .start();
  let amqpConnection;
  try {
    const amqpUrl = new URL(rabbit.getAmqpUrl());
    amqpUrl.username = "parity";
    amqpUrl.password = "test-password";
    const name = randomUUID();
    amqpConnection = await amqp.connect(amqpUrl.toString(), {
      clientProperties: { connection_name: name },
    });
    const channel = await amqpConnection.createConfirmChannel();
    const queues = queueNames("parity");
    await declareTopology(channel, "parity", ["order.created"], async () => {});
    const policy = await rabbit.exec([
      "rabbitmqctl",
      "set_policy",
      "safe-retry",
      "^service\\..*\\.messages\\.retry$",
      JSON.stringify(retryPolicyDefinition),
      "--apply-to",
      "quorum_queues",
    ]);
    expect(policy.exitCode).toBe(0);

    const origin = `http://${rabbit.getHost()}:${rabbit.getMappedPort(15672)}`;
    const get = async (path) => {
      const response = await fetch(origin + path, {
        headers: {
          authorization: `Basic ${Buffer.from("parity:test-password").toString("base64")}`,
        },
      });
      expect(response.status, path).toBe(200);
      return response.json();
    };
    // The management API lists connections and applies policies a moment late.
    const eventually = async (path, accept) => {
      for (let attempt = 0; ; attempt++) {
        const body = await get(path);
        if (accept(body) || attempt === 50) return body;
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
    };

    const connections = await eventually(paths.connections, (list) =>
      list.some((entry) => entry.client_properties?.connection_name === name),
    );
    const own = connections.filter(
      (entry) => entry.client_properties?.connection_name === name,
    );
    expect(own).toHaveLength(1);
    expect(own[0]).toMatchObject(connection(name));

    expect(await get(paths.featureFlags)).toContainEqual(
      expect.objectContaining(streamQueueFlag),
    );

    const retry = await eventually(
      paths.queue("/", queues.retry),
      (queue) =>
        Object.keys(queue.effective_policy_definition ?? {}).length > 0,
    );
    expect(retry.arguments).toMatchObject(retryQueueArguments(queues.primary));
    expect(retry).toMatchObject(retryQueue(queues.primary));

    const bindings = await get(paths.bindings("/", queues.primary));
    expect(bindings).toContainEqual(
      expect.objectContaining(defaultExchangeBinding(queues.primary)),
    );
    expect(
      bindings.filter((entry) => entry.source === "service.events"),
    ).toEqual([expect.objectContaining(binding("order.created"))]);
  } finally {
    await amqpConnection?.close();
    await rabbit.stop();
  }
}, 120_000);
