import type {
  ConfirmChannel,
  ConsumeMessage,
  MessageProperties,
  MessagePropertyHeaders,
} from "amqplib";
import { expect, test, vi } from "vitest";
import {
  type DeliveryServices,
  processDelivery,
} from "../../src/adapters/inbound/messaging/consumer.ts";
import type { EventMessage } from "../../src/application/messaging/contract.ts";
import { HandlerFailure } from "../../src/application/messaging/ports.ts";

const content = Buffer.from("event bytes");
const message = (
  overrides: Partial<MessageProperties> = {},
): ConsumeMessage => {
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
      consumerTag: "ctag",
    },
    properties: properties as MessageProperties,
  };
};
const event: EventMessage = {
  id: "m-1",
  type: "order.created",
  payload: content,
};
const queues = {
  primary: "service.orders-api.messages",
  retry: "service.orders-api.messages.retry",
  dead: "service.orders-api.messages.dead",
};

function harness(handle: DeliveryServices["handle"] = async () => undefined) {
  const log: unknown[][] = [];
  const channel = {
    ack: vi.fn<ConfirmChannel["ack"]>((delivery) => {
      log.push(["ack", delivery]);
    }),
  };
  // processDelivery only acknowledges through the channel.
  const confirmChannel = channel as unknown as ConfirmChannel;
  const services = {
    handle: vi.fn<DeliveryServices["handle"]>(async (received) => {
      log.push(["handle", received]);
      await handle(received);
    }),
    reportFailure: vi.fn<DeliveryServices["reportFailure"]>(
      (error, received) => {
        log.push(["report", error, received]);
      },
    ),
    publish: vi.fn<DeliveryServices["publish"]>(async (...args) => {
      log.push(["publish", ...args]);
    }),
  } satisfies DeliveryServices;
  const verify = vi.fn(async () => {
    log.push(["verify"]);
  });
  const deliver = (delivery: ConsumeMessage, maxRetries = 3) =>
    processDelivery(
      confirmChannel,
      delivery,
      "orders-api",
      maxRetries,
      services,
      verify,
    );
  return { log, channel, services, verify, deliver };
}
const failing =
  (error: Error = new HandlerFailure(new Error("boom"))) =>
  async (): Promise<never> => {
    throw error;
  };

test("acknowledges a handled event without publishing", async () => {
  const { log, deliver } = harness();
  const delivery = message();
  await deliver(delivery);
  expect(log).toEqual([
    ["handle", event],
    ["ack", delivery],
  ]);
});

test("a handler failure retries with the next count, verified on both sides", async () => {
  const error = new HandlerFailure(new Error("boom"));
  const { log, deliver } = harness(failing(error));
  const delivery = message({
    headers: { trace: "t-1", "x-service-retry-count": 1 },
  });
  await deliver(delivery);
  expect(log).toEqual([
    ["handle", event],
    ["report", error, event],
    ["verify"],
    [
      "publish",
      "",
      queues.retry,
      content,
      {
        messageId: "m-1",
        type: "order.created",
        expiration: "60000",
        headers: { trace: "t-1", "x-service-retry-count": 2 },
      },
    ],
    ["verify"],
    ["ack", delivery],
  ]);
  expect(delivery.properties.headers).toEqual({
    trace: "t-1",
    "x-service-retry-count": 1,
  });
});

test("a first failure without headers starts the retry count", async () => {
  const { services, deliver } = harness(failing());
  await deliver(message({ headers: undefined }));
  expect(services.publish).toHaveBeenCalledWith("", queues.retry, content, {
    messageId: "m-1",
    type: "order.created",
    expiration: "60000",
    headers: { "x-service-retry-count": 1 },
  });
});

test("the last allowed retry still goes to the retry queue", async () => {
  const { services, deliver } = harness(failing());
  await deliver(message({ headers: { "x-service-retry-count": 2 } }), 3);
  expect(services.publish.mock.calls[0]?.[1]).toBe(queues.retry);
});

test("exhausted retries dead-letter the delivery without its expiration", async () => {
  const limits: [count: number, maxRetries: number][] = [
    [3, 3],
    [0, 0],
    [2147483647, 2147483647],
  ];
  for (const [count, maxRetries] of limits) {
    const { log, verify, deliver } = harness(failing());
    const delivery = message({
      headers: { trace: "t-1", "x-service-retry-count": count },
    });
    await deliver(delivery, maxRetries);
    const published = log.find((entry) => entry[0] === "publish");
    expect(published).toEqual([
      "publish",
      "",
      queues.dead,
      content,
      {
        messageId: "m-1",
        type: "order.created",
        headers: { trace: "t-1", "x-service-retry-count": count },
      },
    ]);
    expect(verify).not.toHaveBeenCalled();
    expect(log.at(-1)).toEqual(["ack", delivery]);
    expect(delivery.properties.expiration).toBe("60000");
  }
});

test("malformed deliveries are dead-lettered without running the handler", async () => {
  for (const properties of [
    { messageId: undefined },
    { messageId: "" },
    { messageId: 7 },
    { type: undefined },
    { type: 7 },
    { type: "order.*" },
    { headers: { "x-service-retry-count": "1" } },
    { headers: { "x-service-retry-count": -1 } },
    { headers: { "x-service-retry-count": 1.5 } },
    { headers: { "x-service-retry-count": 2147483648 } },
    { headers: { "x-service-retry-count": null } },
  ]) {
    const { services, verify, channel, deliver } = harness();
    const delivery = message(properties);
    await deliver(delivery);
    expect(services.handle).not.toHaveBeenCalled();
    expect(services.reportFailure).not.toHaveBeenCalled();
    expect(verify).not.toHaveBeenCalled();
    expect(services.publish).toHaveBeenCalledOnce();
    expect(services.publish.mock.calls[0]?.[1]).toBe(queues.dead);
    expect(services.publish.mock.calls[0]?.[3]).not.toHaveProperty(
      "expiration",
    );
    expect(channel.ack).toHaveBeenCalledWith(delivery);
  }
});

test("a retry count inherited from a prototype is ignored", async () => {
  const { services, deliver } = harness(failing());
  const headers: MessagePropertyHeaders = {};
  Object.setPrototypeOf(headers, { "x-service-retry-count": 5 });
  await deliver(message({ headers }));
  expect(services.publish.mock.calls[0]?.[1]).toBe(queues.retry);
  expect(services.publish.mock.calls[0]?.[3]).toHaveProperty(
    ["headers", "x-service-retry-count"],
    1,
  );
});

test("an unexpected handler error is not acknowledged", async () => {
  const error = new Error("bug");
  const { services, channel, deliver } = harness(failing(error));
  await expect(deliver(message())).rejects.toBe(error);
  expect(services.publish).not.toHaveBeenCalled();
  expect(channel.ack).not.toHaveBeenCalled();
});

test("a failed retry publish is not acknowledged", async () => {
  const { services, channel, verify, deliver } = harness(failing());
  const error = new Error("publish failed");
  services.publish.mockRejectedValueOnce(error);
  await expect(deliver(message())).rejects.toBe(error);
  expect(verify).toHaveBeenCalledOnce();
  expect(channel.ack).not.toHaveBeenCalled();
});

test("refuses retry limits outside a 32-bit count", async () => {
  for (const maxRetries of [-1, 1.5, 2147483648, Number.NaN]) {
    const { services, channel, deliver } = harness();
    await expect(deliver(message(), maxRetries)).rejects.toThrow(
      "Invalid retry limit",
    );
    expect(services.handle).not.toHaveBeenCalled();
    expect(channel.ack).not.toHaveBeenCalled();
  }
  const { channel, deliver } = harness();
  await deliver(message(), 2147483647);
  expect(channel.ack).toHaveBeenCalledOnce();
});
