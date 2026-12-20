import type { ConfirmChannel, Message, Options } from "amqplib";
import {
  type EventMessage,
  queueNames,
  validateEvent,
} from "../../../application/messaging/contract.js";

/** RabbitMQ returned a mandatory publish because no queue is bound to its routing key. */
export class UnroutableMessage extends Error {
  constructor(
    readonly exchange: string,
    readonly routingKey: string,
    readonly messageId: string | undefined,
  ) {
    super(
      `RabbitMQ returned an unroutable message: no queue is bound to routing key "${routingKey}" on ${exchange === "" ? "the default exchange" : `exchange "${exchange}"`}`,
    );
    this.name = "UnroutableMessage";
  }
}

export async function publishConfirmed(
  channel: ConfirmChannel,
  exchange: string,
  routingKey: string,
  content: Buffer,
  properties: Options.Publish,
): Promise<void> {
  const result = { returned: false };
  const onReturn = (message: Message): void => {
    if (
      message.fields.exchange === exchange &&
      message.fields.routingKey === routingKey &&
      message.properties.messageId === properties.messageId &&
      message.properties.type === properties.type &&
      message.content.equals(content)
    )
      result.returned = true;
  };
  channel.on("return", onReturn);
  try {
    const { promise, resolve, reject } = Promise.withResolvers<undefined>();
    channel.publish(
      exchange,
      routingKey,
      content,
      {
        ...properties,
        persistent: true,
        mandatory: true,
      },
      (error: unknown) => {
        if (error === null || error === undefined) resolve(undefined);
        else reject(error);
      },
    );
    await promise;
    if (result.returned)
      throw new UnroutableMessage(exchange, routingKey, properties.messageId);
  } finally {
    channel.removeListener("return", onReturn);
  }
}

export async function publishEvent(
  channel: ConfirmChannel,
  event: EventMessage,
): Promise<void> {
  validateEvent(event);
  await publishConfirmed(channel, "service.events", event.type, event.payload, {
    messageId: event.id,
    type: event.type,
  });
}

export async function declareTopology(
  channel: ConfirmChannel,
  identity: string,
  bindings: string[],
  verifyExistingBindings: () => Promise<void>,
  retryDelayMs = 1000,
): Promise<void> {
  const queues = queueNames(identity);
  if (
    !Number.isInteger(retryDelayMs) ||
    retryDelayMs < 1 ||
    retryDelayMs > 2147483647
  )
    throw new Error("Invalid retry delay");
  for (const binding of bindings) {
    if (
      binding === "" ||
      binding.includes("\0") ||
      Buffer.byteLength(binding) > 255
    )
      throw new Error("Invalid topic binding");
  }
  await channel.assertExchange("service.events", "topic", { durable: true });
  await channel.assertQueue(queues.primary, { durable: true });
  await channel.assertQueue(queues.dead, { durable: true });
  await channel.assertQueue(queues.retry, {
    durable: true,
    arguments: {
      "x-queue-type": "quorum",
      "x-message-ttl": retryDelayMs,
      "x-dead-letter-exchange": "",
      "x-dead-letter-routing-key": queues.primary,
    },
  });
  // Deployment must coordinate subscription changes across replicas; this check is not a distributed lock.
  await verifyExistingBindings();
  for (const binding of bindings)
    await channel.bindQueue(queues.primary, "service.events", binding);
}
