import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
  consume,
  redriveOne,
} from "../../src/adapters/inbound/messaging/consumer.ts";
import { HandlerFailure } from "../../src/application/messaging/ports.ts";

const content = Buffer.from("event bytes");
const message = (properties = {}) => ({
  content,
  fields: {},
  properties: {
    messageId: "m-1",
    type: "order.created",
    headers: { trace: "t-1" },
    expiration: "60000",
    ...properties,
  },
});
const event = { id: "m-1", type: "order.created", payload: content };
const queues = {
  primary: "service.orders-api.messages",
  retry: "service.orders-api.messages.retry",
  dead: "service.orders-api.messages.dead",
};

// consume() checks the broker through the management API before it subscribes.
const management = {
  "/api/connections": () => [
    { client_properties: { connection_name: "svc" }, vhost: "/" },
  ],
  "/api/feature-flags": () => [{ name: "stream_queue", state: "enabled" }],
  "/api/queues/%2F/service.orders-api.messages.retry": () => ({
    arguments: {
      "x-queue-type": "quorum",
      "x-dead-letter-exchange": "",
      "x-dead-letter-routing-key": queues.primary,
    },
    effective_policy_definition: {
      "dead-letter-strategy": "at-least-once",
      overflow: "reject-publish",
      "dead-letter-exchange": "",
    },
  }),
  "/api/queues/%2F/service.orders-api.messages/bindings": () => [
    { source: "service.events", routing_key: "order.created", arguments: {} },
  ],
};
let requests;
beforeEach(() => {
  requests = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url) => {
      const path = new URL(String(url)).pathname;
      requests.push(path);
      const route = management[path];
      return route ? Response.json(route()) : new Response("", { status: 500 });
    }),
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
});

function subscriber(handle = async () => {}) {
  const log = [];
  const channel = {
    prefetch: vi.fn(async (count) => log.push(["prefetch", count])),
    consume: vi.fn(async (queue, onMessage, options) => {
      log.push(["consume", queue, options]);
      channel.deliver = onMessage;
      return { consumerTag: "ctag-1" };
    }),
    ack: vi.fn((delivery) => log.push(["ack", delivery])),
    close: vi.fn(async () => log.push(["close"])),
  };
  const services = {
    handle: vi.fn(handle),
    reportFailure: vi.fn(),
    publish: vi.fn(async () => {}),
  };
  const onError = vi.fn();
  const start = () =>
    consume(channel, {
      identity: "orders-api",
      vhost: "/",
      managementUrl: "http://guest:guest@mgmt.test:15672",
      connectionName: "svc",
      bindings: ["order.created"],
      maxRetries: 2,
      services,
      onError,
    });
  return { log, channel, services, onError, start };
}

test("subscribes one delivery at a time after checking the broker", async () => {
  const { log, start } = subscriber();
  await expect(start()).resolves.toBe("ctag-1");
  expect(requests).toEqual([
    "/api/connections",
    "/api/feature-flags",
    "/api/queues/%2F/service.orders-api.messages.retry",
    "/api/queues/%2F/service.orders-api.messages/bindings",
  ]);
  expect(log).toEqual([
    ["prefetch", 1],
    ["consume", queues.primary, { noAck: false }],
  ]);
});

test("does not subscribe when the broker check fails", async () => {
  const retryQueue =
    management["/api/queues/%2F/service.orders-api.messages.retry"];
  management["/api/queues/%2F/service.orders-api.messages.retry"] = () => ({});
  try {
    const { channel, start } = subscriber();
    await expect(start()).rejects.toThrow(
      "RabbitMQ retry policy verification failed",
    );
    expect(channel.prefetch).not.toHaveBeenCalled();
    expect(channel.consume).not.toHaveBeenCalled();
  } finally {
    management["/api/queues/%2F/service.orders-api.messages.retry"] =
      retryQueue;
  }
});

test("handles deliveries and re-checks the broker around each retry", async () => {
  const { channel, services, start } = subscriber();
  await start();
  const handled = message();
  channel.deliver(handled);
  await vi.waitFor(() => expect(channel.ack).toHaveBeenCalledOnce());
  expect(channel.ack.mock.calls[0][0]).toBe(handled);
  requests.length = 0;
  services.handle.mockRejectedValueOnce(new HandlerFailure(new Error("boom")));
  const retried = message();
  channel.deliver(retried);
  await vi.waitFor(() => expect(channel.ack).toHaveBeenCalledTimes(2));
  expect(channel.ack.mock.calls[1][0]).toBe(retried);
  expect(services.publish.mock.calls[0][1]).toBe(queues.retry);
  expect(requests).toEqual([
    "/api/connections",
    "/api/feature-flags",
    "/api/queues/%2F/service.orders-api.messages.retry",
    "/api/connections",
    "/api/feature-flags",
    "/api/queues/%2F/service.orders-api.messages.retry",
  ]);
});

test("a cancelled subscription is reported", async () => {
  const { channel, onError, start } = subscriber();
  await start();
  channel.deliver(null);
  expect(onError).toHaveBeenCalledOnce();
  expect(onError.mock.calls[0][0].message).toBe("RabbitMQ cancelled consumer");
  expect(channel.close).not.toHaveBeenCalled();
});

test("a delivery that cannot be settled reports and closes the channel", async () => {
  const error = new Error("bug");
  const { channel, onError, start } = subscriber(async () => {
    throw error;
  });
  await start();
  channel.deliver(message());
  await vi.waitFor(() => expect(channel.close).toHaveBeenCalledOnce());
  expect(onError).toHaveBeenCalledWith(error);
  const closeError = new Error("close failed");
  channel.close.mockRejectedValueOnce(closeError);
  channel.deliver(message());
  await vi.waitFor(() => expect(onError).toHaveBeenCalledWith(closeError));
  expect(channel.ack).not.toHaveBeenCalled();
});

function deadLetterChannel(delivery) {
  return {
    get: vi.fn(async () => delivery),
    ack: vi.fn(),
    nack: vi.fn(),
  };
}

test("redrive reports an empty dead-letter queue", async () => {
  const channel = deadLetterChannel(false);
  const publish = vi.fn();
  await expect(redriveOne(channel, "orders-api", publish)).resolves.toBe(false);
  expect(channel.get).toHaveBeenCalledWith(queues.dead, { noAck: false });
  expect(publish).not.toHaveBeenCalled();
});

test("redrive moves one dead letter back with a fresh retry count", async () => {
  const delivery = message({
    headers: {
      trace: "t-1",
      "x-service-retry-count": 3,
      "x-death": [{ count: 1 }],
    },
  });
  const channel = deadLetterChannel(delivery);
  const publish = vi.fn(async () => {});
  await expect(redriveOne(channel, "orders-api", publish)).resolves.toBe(true);
  expect(publish).toHaveBeenCalledWith("", queues.primary, content, {
    messageId: "m-1",
    type: "order.created",
    expiration: "60000",
    headers: { trace: "t-1", "x-death": [{ count: 1 }] },
  });
  expect(channel.ack).toHaveBeenCalledWith(delivery);
  expect(channel.nack).not.toHaveBeenCalled();
  expect(delivery.properties.headers["x-service-retry-count"]).toBe(3);
  const bare = message({ headers: undefined });
  await redriveOne(deadLetterChannel(bare), "orders-api", publish);
  expect(publish.mock.calls[1][3].headers).toEqual({});
});

test("a failed redrive returns the dead letter to its queue", async () => {
  const delivery = message();
  const channel = deadLetterChannel(delivery);
  const error = new Error("publish failed");
  await expect(
    redriveOne(
      channel,
      "orders-api",
      vi.fn(async () => {
        throw error;
      }),
    ),
  ).rejects.toBe(error);
  expect(channel.nack).toHaveBeenCalledWith(delivery, false, true);
  expect(channel.ack).not.toHaveBeenCalled();
});
