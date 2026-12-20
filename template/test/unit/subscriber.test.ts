import type {
  ConfirmChannel,
  ConsumeMessage,
  GetMessage,
  MessageProperties,
  XDeath,
} from "amqplib";
import { afterEach, beforeEach, expect, type Mock, test, vi } from "vitest";
import {
  consume,
  type DeliveryServices,
  redriveOne,
} from "../../src/adapters/inbound/messaging/consumer.ts";
import { HandlerFailure } from "../../src/application/messaging/ports.ts";
import {
  binding,
  connection,
  paths,
  retryQueue,
  streamQueueFlag,
} from "../contracts/rabbitmq-management.ts";

const content = Buffer.from("event bytes");
type Delivery = ConsumeMessage & GetMessage;
const message = (overrides: Partial<MessageProperties> = {}): Delivery => {
  // Only the properties the consumer reads; amqplib fills in the rest.
  const properties: Partial<MessageProperties> = {
    messageId: "m-1",
    type: "order.created",
    headers: { trace: "t-1" },
    expiration: "60000",
    ...overrides,
  };
  return {
    content,
    fields: {
      deliveryTag: 1,
      redelivered: false,
      exchange: "service.events",
      routingKey: "order.created",
      consumerTag: "ctag-1",
      messageCount: 0,
    },
    properties: properties as MessageProperties,
  };
};
const queues = {
  primary: "service.orders-api.messages",
  retry: "service.orders-api.messages.retry",
  dead: "service.orders-api.messages.dead",
};

// consume() checks the broker through the management API before it subscribes.
const retryPath = paths.queue("/", queues.retry);
const management: Record<string, (() => unknown) | undefined> = {
  [paths.connections]: () => [connection("svc")],
  [paths.featureFlags]: () => [streamQueueFlag],
  [retryPath]: () => retryQueue(queues.primary),
  [paths.bindings("/", queues.primary)]: () => [binding("order.created")],
};
let requests: string[];
beforeEach(() => {
  requests = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: URL | string) => {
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

type OnMessage = (message: ConsumeMessage | null) => void;
type SubscriberChannel = Omit<
  ConfirmChannel,
  "prefetch" | "consume" | "ack" | "close"
> & {
  prefetch: Mock<ConfirmChannel["prefetch"]>;
  consume: Mock<ConfirmChannel["consume"]>;
  ack: Mock<ConfirmChannel["ack"]>;
  close: Mock<ConfirmChannel["close"]>;
  deliver: OnMessage;
};

function subscriber(
  handle: DeliveryServices["handle"] = async () => undefined,
) {
  const log: unknown[][] = [];
  const fake = {
    prefetch: vi.fn<ConfirmChannel["prefetch"]>(async (count) => {
      log.push(["prefetch", count]);
      return {};
    }),
    consume: vi.fn<ConfirmChannel["consume"]>(
      async (queue, onMessage, options) => {
        log.push(["consume", queue, options]);
        channel.deliver = onMessage;
        return { consumerTag: "ctag-1" };
      },
    ),
    ack: vi.fn<ConfirmChannel["ack"]>((delivery) => {
      log.push(["ack", delivery]);
    }),
    close: vi.fn<ConfirmChannel["close"]>(async () => {
      log.push(["close"]);
    }),
    deliver: (): void => {
      throw new Error("Not subscribed yet");
    },
  };
  // consume() only prefetches, subscribes, acknowledges and closes.
  const channel = fake as unknown as SubscriberChannel;
  const services = {
    handle: vi.fn(handle),
    reportFailure: vi.fn<DeliveryServices["reportFailure"]>(),
    publish: vi.fn<DeliveryServices["publish"]>(async () => undefined),
  } satisfies DeliveryServices;
  const onError = vi.fn<(error: unknown) => void>();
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
    paths.connections,
    paths.featureFlags,
    retryPath,
    paths.bindings("/", queues.primary),
  ]);
  expect(log).toEqual([
    ["prefetch", 1],
    ["consume", queues.primary, { noAck: false }],
  ]);
});

test("does not subscribe when the broker check fails", async () => {
  const healthy = management[retryPath];
  management[retryPath] = () => ({});
  try {
    const { channel, start } = subscriber();
    await expect(start()).rejects.toThrow(
      "RabbitMQ retry policy verification failed",
    );
    expect(channel.prefetch).not.toHaveBeenCalled();
    expect(channel.consume).not.toHaveBeenCalled();
  } finally {
    management[retryPath] = healthy;
  }
});

test("handles deliveries and re-checks the broker around each retry", async () => {
  const { channel, services, start } = subscriber();
  await start();
  const handled = message();
  channel.deliver(handled);
  await vi.waitFor(() => {
    expect(channel.ack).toHaveBeenCalledOnce();
  });
  expect(channel.ack.mock.calls[0]?.[0]).toBe(handled);
  requests.length = 0;
  services.handle.mockRejectedValueOnce(new HandlerFailure(new Error("boom")));
  const retried = message();
  channel.deliver(retried);
  await vi.waitFor(() => {
    expect(channel.ack).toHaveBeenCalledTimes(2);
  });
  expect(channel.ack.mock.calls[1]?.[0]).toBe(retried);
  expect(services.publish.mock.calls[0]?.[1]).toBe(queues.retry);
  expect(requests).toEqual([
    paths.connections,
    paths.featureFlags,
    retryPath,
    paths.connections,
    paths.featureFlags,
    retryPath,
  ]);
});

test("a cancelled subscription is reported", async () => {
  const { channel, onError, start } = subscriber();
  await start();
  channel.deliver(null);
  expect(onError).toHaveBeenCalledOnce();
  expect(onError.mock.calls[0]?.[0]).toHaveProperty(
    "message",
    "RabbitMQ cancelled consumer",
  );
  expect(channel.close).not.toHaveBeenCalled();
});

test("a delivery that cannot be settled reports and closes the channel", async () => {
  const error = new Error("bug");
  const { channel, onError, start } = subscriber(async () => {
    throw error;
  });
  await start();
  channel.deliver(message());
  await vi.waitFor(() => {
    expect(channel.close).toHaveBeenCalledOnce();
  });
  expect(onError).toHaveBeenCalledWith(error);
  const closeError = new Error("close failed");
  channel.close.mockRejectedValueOnce(closeError);
  channel.deliver(message());
  await vi.waitFor(() => {
    expect(onError).toHaveBeenCalledWith(closeError);
  });
  expect(channel.ack).not.toHaveBeenCalled();
});

type DeadLetterChannel = Omit<ConfirmChannel, "get" | "ack" | "nack"> & {
  get: Mock<ConfirmChannel["get"]>;
  ack: Mock<ConfirmChannel["ack"]>;
  nack: Mock<ConfirmChannel["nack"]>;
};

function deadLetterChannel(delivery: GetMessage | false) {
  // redriveOne only gets, acknowledges and rejects.
  return {
    get: vi.fn<ConfirmChannel["get"]>(async () => delivery),
    ack: vi.fn<ConfirmChannel["ack"]>(),
    nack: vi.fn<ConfirmChannel["nack"]>(),
  } as unknown as DeadLetterChannel;
}

test("redrive reports an empty dead-letter queue", async () => {
  const channel = deadLetterChannel(false);
  const publish = vi.fn<DeliveryServices["publish"]>();
  await expect(redriveOne(channel, "orders-api", publish)).resolves.toBe(false);
  expect(channel.get).toHaveBeenCalledWith(queues.dead, { noAck: false });
  expect(publish).not.toHaveBeenCalled();
});

test("redrive moves one dead letter back with a fresh retry count", async () => {
  const death: XDeath = {
    count: 1,
    reason: "rejected",
    queue: queues.primary,
    time: { "!": "timestamp", value: 1_700_000_000 },
    exchange: "",
    "routing-keys": [queues.primary],
  };
  const delivery = message({
    headers: {
      trace: "t-1",
      "x-service-retry-count": 3,
      // A copy, so redriving cannot change the expected value in place.
      "x-death": [structuredClone(death)],
    },
  });
  const channel = deadLetterChannel(delivery);
  const publish = vi.fn<DeliveryServices["publish"]>(async () => undefined);
  await expect(redriveOne(channel, "orders-api", publish)).resolves.toBe(true);
  expect(publish).toHaveBeenCalledWith("", queues.primary, content, {
    messageId: "m-1",
    type: "order.created",
    expiration: "60000",
    headers: { trace: "t-1", "x-death": [death] },
  });
  expect(channel.ack).toHaveBeenCalledWith(delivery);
  expect(channel.nack).not.toHaveBeenCalled();
  expect(delivery.properties.headers?.["x-service-retry-count"]).toBe(3);
  const bare = message({ headers: undefined });
  await redriveOne(deadLetterChannel(bare), "orders-api", publish);
  expect(publish.mock.calls[1]?.[3].headers).toEqual({});
});

test("a failed redrive returns the dead letter to its queue", async () => {
  const delivery = message();
  const channel = deadLetterChannel(delivery);
  const error = new Error("publish failed");
  await expect(
    redriveOne(
      channel,
      "orders-api",
      vi.fn<DeliveryServices["publish"]>(async () => {
        throw error;
      }),
    ),
  ).rejects.toBe(error);
  expect(channel.nack).toHaveBeenCalledWith(delivery, false, true);
  expect(channel.ack).not.toHaveBeenCalled();
});
