import { EventEmitter } from "node:events";
import type { ConfirmChannel, Options } from "amqplib";
import { expect, type Mock, test, vi } from "vitest";
import {
  declareTopology,
  publishConfirmed,
  publishEvent,
  UnroutableMessage,
} from "../../src/adapters/outbound/rabbitmq/messaging.ts";

const content = Buffer.from("event bytes");
const properties = {
  messageId: "m-1",
  type: "order.created",
  headers: { a: 1 },
} satisfies Options.Publish;

type PublishCallback = (error: Error | null) => void;
interface Published {
  exchange: string;
  routingKey: string;
  body: Buffer;
  options: Options.Publish | undefined;
}
type Publish = (
  exchange: string,
  routingKey: string,
  body: Buffer,
  options: Options.Publish | undefined,
  callback: PublishCallback,
) => boolean;
type Confirm = (
  channel: EventEmitter,
  published: Published,
  callback: PublishCallback,
) => void;
type FakeConfirmChannel = Omit<ConfirmChannel, "publish"> & {
  publish: Mock<Publish>;
};

// confirm(channel, published, callback) decides what the broker does with a publish.
function confirmChannel(
  confirm: Confirm = (_channel, _published, callback) => {
    callback(null);
  },
): FakeConfirmChannel {
  const emitter = new EventEmitter();
  const publish = vi.fn<Publish>(
    (exchange, routingKey, body, options, callback) => {
      queueMicrotask(() => {
        confirm(emitter, { exchange, routingKey, body, options }, callback);
      });
      return true;
    },
  );
  // Only the events and publish that publishConfirmed uses are faked.
  return Object.assign(emitter, { publish }) as unknown as FakeConfirmChannel;
}
interface ReturnedOverrides {
  fields?: { exchange?: string; routingKey?: string };
  properties?: { messageId?: string; type?: string };
  content?: Buffer;
}
const returned = (overrides: ReturnedOverrides = {}) => ({
  fields: {
    exchange: "service.events",
    routingKey: "order.created",
    ...overrides.fields,
  },
  properties: {
    messageId: "m-1",
    type: "order.created",
    ...overrides.properties,
  },
  content: overrides.content ?? content,
});

test("publishes persistent, mandatory messages and waits for the confirm", async () => {
  const channel = confirmChannel();
  await publishConfirmed(channel, "service.events", "order.created", content, {
    ...properties,
    persistent: false,
    mandatory: false,
  });
  expect(channel.publish).toHaveBeenCalledOnce();
  expect(channel.publish.mock.calls[0]?.slice(0, 4)).toEqual([
    "service.events",
    "order.created",
    content,
    { ...properties, persistent: true, mandatory: true },
  ]);
  expect(channel.listenerCount("return")).toBe(0);
});

test("a negative confirm rejects the publish", async () => {
  const error = new Error("nacked");
  const channel = confirmChannel((_channel, _published, callback) => {
    callback(error);
  });
  await expect(
    publishConfirmed(
      channel,
      "service.events",
      "order.created",
      content,
      properties,
    ),
  ).rejects.toBe(error);
  expect(channel.listenerCount("return")).toBe(0);
});

test("an unroutable publish is refused even when confirmed", async () => {
  const channel = confirmChannel((broker, _published, callback) => {
    broker.emit("return", returned());
    callback(null);
  });
  const error = await publishConfirmed(
    channel,
    "service.events",
    "order.created",
    content,
    properties,
  ).catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(UnroutableMessage);
  expect(error).toMatchObject({
    name: "UnroutableMessage",
    exchange: "service.events",
    routingKey: "order.created",
    messageId: "m-1",
    message:
      'RabbitMQ returned an unroutable message: no queue is bound to routing key "order.created" on exchange "service.events"',
  });
  expect(channel.listenerCount("return")).toBe(0);
});

test("an unroutable publish to the default exchange says so", async () => {
  const channel = confirmChannel((broker, _published, callback) => {
    broker.emit("return", returned({ fields: { exchange: "" } }));
    callback(null);
  });
  await expect(
    publishConfirmed(channel, "", "order.created", content, properties),
  ).rejects.toThrow(
    'no queue is bound to routing key "order.created" on the default exchange',
  );
});

test("returns of other messages do not fail the publish", async () => {
  for (const other of [
    returned({ fields: { exchange: "other" } }),
    returned({ fields: { routingKey: "order.paid" } }),
    returned({ properties: { messageId: "m-2" } }),
    returned({ properties: { type: "order.paid" } }),
    returned({ content: Buffer.from("other bytes") }),
  ]) {
    const channel = confirmChannel((broker, _published, callback) => {
      broker.emit("return", other);
      callback(null);
    });
    await expect(
      publishConfirmed(
        channel,
        "service.events",
        "order.created",
        content,
        properties,
      ),
    ).resolves.toBeUndefined();
  }
});

test("events are validated and published to service.events by type", async () => {
  const channel = confirmChannel();
  await publishEvent(channel, {
    id: "m-1",
    type: "order.created",
    payload: content,
  });
  expect(channel.publish.mock.calls[0]?.slice(0, 4)).toEqual([
    "service.events",
    "order.created",
    content,
    {
      messageId: "m-1",
      type: "order.created",
      persistent: true,
      mandatory: true,
    },
  ]);
  await expect(
    publishEvent(channel, { id: "", type: "order.created", payload: content }),
  ).rejects.toThrow("Message ID and type must be nonempty AMQP short strings");
  expect(channel.publish).toHaveBeenCalledOnce();
});

function topologyChannel() {
  const log: unknown[][] = [];
  const record =
    (name: string) =>
    async (...args: unknown[]) => {
      log.push([name, ...args]);
    };
  return {
    log,
    // Only the declarations declareTopology makes are faked.
    channel: {
      assertExchange: record("assertExchange"),
      assertQueue: record("assertQueue"),
      bindQueue: record("bindQueue"),
    } as unknown as ConfirmChannel,
    verify: async () => {
      log.push(["verify"]);
    },
  };
}

test("declares the exchange, queues and bindings in order", async () => {
  const { log, channel, verify } = topologyChannel();
  await declareTopology(
    channel,
    "orders-api",
    ["order.created", "payment.*"],
    verify,
  );
  expect(log).toEqual([
    ["assertExchange", "service.events", "topic", { durable: true }],
    ["assertQueue", "service.orders-api.messages", { durable: true }],
    ["assertQueue", "service.orders-api.messages.dead", { durable: true }],
    [
      "assertQueue",
      "service.orders-api.messages.retry",
      {
        durable: true,
        arguments: {
          "x-queue-type": "quorum",
          "x-message-ttl": 1000,
          "x-dead-letter-exchange": "",
          "x-dead-letter-routing-key": "service.orders-api.messages",
        },
      },
    ],
    ["verify"],
    [
      "bindQueue",
      "service.orders-api.messages",
      "service.events",
      "order.created",
    ],
    ["bindQueue", "service.orders-api.messages", "service.events", "payment.*"],
  ]);
});

test("accepts retry delays and bindings at their limits", async () => {
  for (const delay of [1, 2147483647]) {
    const { log, channel, verify } = topologyChannel();
    await declareTopology(
      channel,
      "orders-api",
      ["a".repeat(255), `${"é".repeat(127)}a`],
      verify,
      delay,
    );
    expect(log[3]?.[2]).toHaveProperty(["arguments", "x-message-ttl"], delay);
    expect(log.filter((entry) => entry[0] === "bindQueue")).toHaveLength(2);
  }
});

test("refuses bad retry delays and bindings before declaring anything", async () => {
  for (const delay of [0, -1, 1.5, 2147483648]) {
    const { log, channel, verify } = topologyChannel();
    await expect(
      declareTopology(channel, "orders-api", [], verify, delay),
    ).rejects.toThrow("Invalid retry delay");
    expect(log).toEqual([]);
  }
  for (const binding of ["", "order\0created", "é".repeat(128)]) {
    const { log, channel, verify } = topologyChannel();
    await expect(
      declareTopology(
        channel,
        "orders-api",
        ["order.created", binding],
        verify,
      ),
    ).rejects.toThrow("Invalid topic binding");
    expect(log).toEqual([]);
  }
});
