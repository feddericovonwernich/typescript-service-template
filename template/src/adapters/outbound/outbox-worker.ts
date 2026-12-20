import { setTimeout as delay } from "node:timers/promises";
import { metrics } from "@opentelemetry/api";
import { UnroutableMessage } from "./rabbitmq/messaging.js";

export interface OutboxWorkerOptions {
  /** Pause after finding the outbox empty, and the first retry delay. A positive, finite number. */
  idleDelayMs?: number;
  /** Longest pause between retries of an unroutable event. A positive, finite number. */
  maxBackoffMs?: number;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

// The timer only rejects when the worker is stopped, which ends the pause.
async function pause(ms: number, signal: AbortSignal): Promise<void> {
  await delay(ms, undefined, { signal }).catch(() => undefined);
}

/**
 * Publishes outbox rows until stopped. An event that no queue is bound to
 * stays in the outbox and is retried with a growing delay, so the service
 * keeps running and sends it once a subscriber binds a queue (ADR-012).
 * Any other failure stops the worker.
 */
export async function runOutboxWorker(
  dispatchOne: () => Promise<boolean>,
  signal: AbortSignal,
  {
    idleDelayMs = 1000,
    maxBackoffMs = 30_000,
    sleep = pause,
  }: OutboxWorkerOptions = {},
): Promise<void> {
  for (const [name, ms] of Object.entries({ idleDelayMs, maxBackoffMs }))
    if (!Number.isFinite(ms) || ms <= 0)
      throw new RangeError(`${name} must be a positive number of milliseconds`);
  const unroutable = metrics
    .getMeter("service-outbox")
    .createCounter("outbox.publish.unroutable");
  let backoff = 0;
  while (!signal.aborted) {
    let wait = 0;
    try {
      if (!(await dispatchOne())) wait = idleDelayMs;
      backoff = 0;
    } catch (error) {
      if (!(error instanceof UnroutableMessage)) throw error;
      backoff = Math.min(backoff > 0 ? backoff * 2 : idleDelayMs, maxBackoffMs);
      wait = backoff;
      unroutable.add(1, { "messaging.rabbitmq.routing_key": error.routingKey });
      console.error(
        `Outbox event ${error.messageId ?? "(no ID)"} is waiting: ${error.message}. It stays in the outbox and is retried in ${String(wait)} ms.`,
      );
    }
    if (wait > 0) await sleep(wait, signal);
  }
}
