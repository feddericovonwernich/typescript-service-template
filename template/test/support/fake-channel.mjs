import { EventEmitter } from "node:events";
import { vi } from "vitest";

// A RabbitMQ confirm channel for the fast tests of startup.ts. It records each
// call in log, confirms every publish, and returns the next publish as
// unroutable when returnNext is set.
export class FakeChannel extends EventEmitter {
  constructor(log) {
    super();
    this.log = log;
    this.dead = [];
    for (const name of [
      "assertExchange",
      "assertQueue",
      "bindQueue",
      "prefetch",
      "checkQueue",
      "ack",
      "nack",
    ]) {
      this[name] = vi.fn(async (...args) => log.push([name, ...args]));
    }
    this.consume = vi.fn(async (queue, onMessage) => {
      this.deliver = onMessage;
      return { consumerTag: "ctag" };
    });
    this.get = vi.fn(async () => this.dead.shift() ?? false);
    this.publish = vi.fn((exchange, routingKey, content, options, callback) => {
      log.push(["publish", exchange, routingKey, content.toString()]);
      // returnNext: the broker returns this publish, as with no bound queue.
      if (this.returnNext) {
        this.returnNext = false;
        const fields = { exchange, routingKey };
        this.emit("return", { fields, content, properties: options });
      }
      queueMicrotask(() => callback(null));
      return true;
    });
    this.close = vi.fn(async () => {
      log.push(["channel.close"]);
      this.emit("close");
    });
  }
}
