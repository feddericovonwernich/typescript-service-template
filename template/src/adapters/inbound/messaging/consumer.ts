import type {
  ConfirmChannel,
  ConsumeMessage,
  GetMessage,
  Options,
} from "amqplib";
import {
  type EventMessage,
  queueNames,
  validateEvent,
} from "../../../application/messaging/contract.js";
import { HandlerFailure } from "../../../application/messaging/ports.js";
import {
  verifyBindings,
  verifyBrokerIdentity,
  verifyRetryPolicy,
} from "./policy.js";

export interface DeliveryServices {
  handle: (event: EventMessage) => Promise<void>;
  reportFailure: (error: HandlerFailure, event: EventMessage) => void;
  publish: (
    exchange: string,
    routingKey: string,
    payload: Buffer,
    properties: Options.Publish,
  ) => Promise<void>;
}

type Delivery = ConsumeMessage | GetMessage;
function properties(message: Delivery): Options.Publish {
  const { headers, ...rest } = message.properties;
  return { ...rest, headers: { ...headers } };
}

export async function processDelivery(
  channel: ConfirmChannel,
  message: Delivery,
  identity: string,
  maxRetries: number,
  services: DeliveryServices,
  verifyRetrySafety: () => Promise<void>,
): Promise<void> {
  if (
    !Number.isInteger(maxRetries) ||
    maxRetries < 0 ||
    maxRetries > 2147483647
  )
    throw new Error("Invalid retry limit");
  const queues = queueNames(identity);
  const headers: Record<string, unknown> = message.properties.headers ?? {};
  const count: unknown = Object.hasOwn(headers, "x-service-retry-count")
    ? headers["x-service-retry-count"]
    : 0;
  const validCount =
    typeof count === "number" &&
    Number.isInteger(count) &&
    count >= 0 &&
    count <= 2147483647;
  const id: unknown = message.properties.messageId;
  const type: unknown = message.properties.type;
  const event: EventMessage = {
    id: typeof id === "string" ? id : "",
    type: typeof type === "string" ? type : "",
    payload: message.content,
  };
  let malformed = !validCount;
  try {
    validateEvent(event);
  } catch {
    malformed = true;
  }
  if (!malformed) {
    let handled = false;
    try {
      await services.handle(event);
      handled = true;
    } catch (error) {
      if (!(error instanceof HandlerFailure)) throw error;
      services.reportFailure(error, event);
    }
    if (handled) {
      channel.ack(message);
      return;
    }
  }
  const retry = !malformed && validCount && count < maxRetries;
  const props = properties(message);
  if (retry) props.headers = { ...headers, "x-service-retry-count": count + 1 };
  if (!retry) delete props.expiration;
  if (retry) await verifyRetrySafety();
  await services.publish(
    "",
    retry ? queues.retry : queues.dead,
    message.content,
    props,
  );
  if (retry) await verifyRetrySafety();
  channel.ack(message);
}

export async function consume(
  channel: ConfirmChannel,
  options: {
    identity: string;
    vhost: string;
    managementUrl: string;
    connectionName: string;
    bindings: string[];
    maxRetries: number;
    services: DeliveryServices;
    onError: (error: unknown) => void;
  },
): Promise<string> {
  const verifyRetrySafety = async (): Promise<void> => {
    await verifyBrokerIdentity(
      options.managementUrl,
      options.connectionName,
      options.vhost,
    );
    await verifyRetryPolicy(
      options.managementUrl,
      options.vhost,
      options.identity,
    );
  };
  await verifyRetrySafety();
  await verifyBindings(
    options.managementUrl,
    options.vhost,
    options.identity,
    options.bindings,
  );
  // ponytail: one in-flight delivery per consumer; raise prefetch with bounded concurrency if throughput requires it.
  await channel.prefetch(1);
  const { consumerTag } = await channel.consume(
    queueNames(options.identity).primary,
    (message) => {
      if (!message) {
        options.onError(new Error("RabbitMQ cancelled consumer"));
        return;
      }
      void processDelivery(
        channel,
        message,
        options.identity,
        options.maxRetries,
        options.services,
        verifyRetrySafety,
      ).catch((error: unknown) => {
        options.onError(error);
        void channel.close().catch(options.onError);
      });
    },
    { noAck: false },
  );
  return consumerTag;
}

export async function redriveOne(
  channel: ConfirmChannel,
  identity: string,
  publish: DeliveryServices["publish"],
): Promise<boolean> {
  const queues = queueNames(identity);
  const message = await channel.get(queues.dead, { noAck: false });
  if (message === false) return false;
  const props = properties(message);
  const headers: Record<string, unknown> = { ...message.properties.headers };
  delete headers["x-service-retry-count"];
  props.headers = headers;
  try {
    await publish("", queues.primary, message.content, props);
  } catch (error) {
    channel.nack(message, false, true);
    throw error;
  }
  channel.ack(message);
  return true;
}
