import { EventEmitter } from "node:events";
import type {
  ConfirmChannel,
  MessageFields,
  MessageProperties,
  Options,
} from "amqplib";
import { vi, type Mock } from "vitest";

/** One recorded call: its name, then its arguments. */
export type LogEntry = [string, ...unknown[]];

/** A message as the tests build it: only the parts startup.ts reads. */
export interface FakeMessage {
  content: Buffer;
  fields: Partial<MessageFields>;
  properties: Partial<MessageProperties>;
}

/** What the fake passes to the handler a consumer registers. */
export type OnMessage = (message: FakeMessage | null) => void;

type Recorded = Mock<(...args: unknown[]) => Promise<number>>;

// A RabbitMQ confirm channel for the fast tests of startup.ts. It records each
// call in log, confirms every publish, and returns the next publish as
// unroutable when returnNext is set.
export class FakeChannel extends EventEmitter {
  readonly log: LogEntry[];
  readonly dead: FakeMessage[] = [];
  returnNext = false;
  #onMessage: OnMessage | undefined;

  readonly assertExchange = this.#recorded("assertExchange");
  readonly assertQueue = this.#recorded("assertQueue");
  readonly bindQueue = this.#recorded("bindQueue");
  readonly prefetch = this.#recorded("prefetch");
  readonly checkQueue = this.#recorded("checkQueue");
  readonly ack = this.#recorded("ack");
  readonly nack = this.#recorded("nack");

  readonly consume: Mock<
    (queue: string, onMessage: OnMessage) => Promise<{ consumerTag: string }>
  > = vi.fn(async (_queue: string, onMessage: OnMessage) => {
    this.#onMessage = onMessage;
    return { consumerTag: "ctag" };
  });

  readonly get: Mock<() => Promise<FakeMessage | false>> = vi.fn(
    async () => this.dead.shift() ?? false,
  );

  readonly publish: Mock<
    (
      exchange: string,
      routingKey: string,
      content: Buffer,
      options: Options.Publish | undefined,
      callback: (error: Error | null) => void,
    ) => boolean
  > = vi.fn(
    (
      exchange: string,
      routingKey: string,
      content: Buffer,
      options: Options.Publish | undefined,
      callback: (error: Error | null) => void,
    ) => {
      this.log.push(["publish", exchange, routingKey, content.toString()]);
      // returnNext: the broker returns this publish, as with no bound queue.
      if (this.returnNext) {
        this.returnNext = false;
        const fields = { exchange, routingKey };
        this.emit("return", { fields, content, properties: options });
      }
      queueMicrotask(() => {
        callback(null);
      });
      return true;
    },
  );

  readonly close: Mock<() => Promise<void>> = vi.fn(async () => {
    this.log.push(["channel.close"]);
    this.emit("close");
  });

  constructor(log: LogEntry[]) {
    super();
    this.log = log;
  }

  /** Hands message to the handler the last consume call registered. */
  deliver(message: FakeMessage | null): void {
    if (!this.#onMessage) throw new Error("nothing consumes from the channel");
    this.#onMessage(message);
  }

  /**
   * This fake as the amqplib type startup.ts expects. The fake implements
   * only the members startup.ts calls, so it is cast to the full interface.
   */
  asConfirmChannel(): ConfirmChannel {
    return this as unknown as ConfirmChannel;
  }

  #recorded(name: string): Recorded {
    return vi.fn(async (...args: unknown[]) => this.log.push([name, ...args]));
  }
}
