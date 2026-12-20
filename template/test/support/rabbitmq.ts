// Helpers for the container tests that drive a real RabbitMQ broker.
import type { StartedRabbitMQContainer } from "@testcontainers/rabbitmq";
import type {
  ConfirmChannel,
  GetMessage,
  MessagePropertyHeaders,
} from "amqplib";

// The next message on a queue that must have one.
export async function take(
  channel: ConfirmChannel,
  queue: string,
): Promise<GetMessage> {
  const message = await channel.get(queue, { noAck: false });
  if (message === false) throw new Error(`${queue} has no message`);
  return message;
}

// The headers of a message the service published (it always sets them).
export function headersOf(message: GetMessage): MessagePropertyHeaders {
  const { headers } = message.properties;
  if (headers === undefined) throw new Error("message has no headers");
  return headers;
}

// A JSON object from the management API.
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// The operator's retry-queue policy, with the given dead-letter strategy.
export function setRetryPolicy(
  rabbit: StartedRabbitMQContainer,
  strategy: string,
): ReturnType<StartedRabbitMQContainer["exec"]> {
  return rabbit.exec([
    "rabbitmqctl",
    "set_policy",
    "safe-retry",
    "^service\\..*\\.messages\\.retry$",
    JSON.stringify({
      "dead-letter-strategy": strategy,
      overflow: "reject-publish",
      "dead-letter-exchange": "",
    }),
    "--apply-to",
    "quorum_queues",
  ]);
}
