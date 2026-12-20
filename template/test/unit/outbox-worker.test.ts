import {
  type Attributes,
  type MeterProvider,
  metrics,
} from "@opentelemetry/api";
import {
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  type MockInstance,
  test,
  vi,
} from "vitest";
import {
  type OutboxWorkerOptions,
  runOutboxWorker,
} from "../../src/adapters/outbound/outbox-worker.ts";
import { UnroutableMessage } from "../../src/adapters/outbound/rabbitmq/messaging.ts";

interface Count {
  meter: string;
  counter: string;
  value: number;
  attributes: Attributes | undefined;
}
const counts: Count[] = [];
beforeAll(() => {
  // The worker only creates counters and adds to them.
  const provider = {
    getMeter: (meter: string) => ({
      createCounter: (counter: string) => ({
        add: (value: number, attributes?: Attributes) => {
          counts.push({ meter, counter, value, attributes });
        },
      }),
    }),
  } as unknown as MeterProvider;
  metrics.setGlobalMeterProvider(provider);
});
let errors: MockInstance<typeof console.error>;
beforeEach(() => {
  counts.length = 0;
  errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => {
  vi.restoreAllMocks();
});

const unroutable = () =>
  new UnroutableMessage("service.events", "orders.order-placed", "m-1");

// Runs the worker over scripted dispatch results; it stops once the script
// is used up and records every pause.
async function run(
  script: (boolean | Error)[],
  options: OutboxWorkerOptions = {},
) {
  const stop = new AbortController();
  const waits: number[] = [];
  const steps = [...script];
  const dispatchOne = vi.fn(async () => {
    const step = steps.shift();
    if (step === undefined) throw new Error("The script is used up");
    if (steps.length === 0) stop.abort();
    if (step instanceof Error) throw step;
    return step;
  });
  const sleep = vi.fn(async (ms: number, signal: AbortSignal) => {
    expect(signal).toBe(stop.signal);
    waits.push(ms);
  });
  await runOutboxWorker(dispatchOne, stop.signal, { sleep, ...options });
  return { waits, dispatchOne };
}

test("sends back to back and pauses only when the outbox is empty", async () => {
  const { waits, dispatchOne } = await run([true, true, false, true]);
  expect(dispatchOne).toHaveBeenCalledTimes(4);
  expect(waits).toEqual([1000]);
});

test("an unroutable event waits with a doubling, capped delay and the worker keeps going", async () => {
  const { waits } = await run(
    [...Array.from({ length: 7 }, unroutable), true, unroutable(), false],
    { idleDelayMs: 100, maxBackoffMs: 3000 },
  );
  expect(waits).toEqual([100, 200, 400, 800, 1600, 3000, 3000, 100, 100]);
  expect(errors).toHaveBeenCalledTimes(8);
  expect(counts).toHaveLength(8);
  expect(counts[0]).toEqual({
    meter: "service-outbox",
    counter: "outbox.publish.unroutable",
    value: 1,
    attributes: { "messaging.rabbitmq.routing_key": "orders.order-placed" },
  });
  expect(errors).toHaveBeenNthCalledWith(
    2,
    'Outbox event m-1 is waiting: RabbitMQ returned an unroutable message: no queue is bound to routing key "orders.order-placed" on exchange "service.events". It stays in the outbox and is retried in 200 ms.',
  );
});

test("an event without an ID is still reported", async () => {
  await run([new UnroutableMessage("service.events", "a.b", undefined), true]);
  expect(errors.mock.calls[0]?.[0]).toMatch(/^Outbox event \(no ID\) /);
});

test("any other failure stops the worker", async () => {
  const error = new Error("database down");
  const stop = new AbortController();
  await expect(
    runOutboxWorker(
      async () => {
        throw error;
      },
      stop.signal,
      { sleep: vi.fn() },
    ),
  ).rejects.toBe(error);
  expect(errors).not.toHaveBeenCalled();
});

test("the default pause ends early when the worker is stopped", async () => {
  const stop = new AbortController();
  const started = Date.now();
  const worker = runOutboxWorker(async () => false, stop.signal, {
    idleDelayMs: 60_000,
  });
  setTimeout(() => {
    stop.abort();
  }, 20);
  await worker;
  expect(Date.now() - started).toBeLessThan(5000);
});

test("refuses a delay that is not a positive number", async () => {
  // Throws, so a delay that slipped through fails here instead of looping.
  const dispatchOne = vi.fn(async (): Promise<boolean> => {
    throw new Error("unexpected dispatch");
  });
  for (const options of [
    { idleDelayMs: 0 },
    { idleDelayMs: -1 },
    { idleDelayMs: Number.NaN },
    { maxBackoffMs: 0 },
    { maxBackoffMs: Number.POSITIVE_INFINITY },
  ]) {
    const name = Object.keys(options)[0] ?? "";
    await expect(
      runOutboxWorker(dispatchOne, new AbortController().signal, options),
    ).rejects.toThrow(`${name} must be a positive number of milliseconds`);
  }
  expect(dispatchOne).not.toHaveBeenCalled();
});

test("a stopped worker does not dispatch", async () => {
  const stop = new AbortController();
  stop.abort();
  const dispatchOne = vi.fn<() => Promise<boolean>>();
  await runOutboxWorker(dispatchOne, stop.signal);
  expect(dispatchOne).not.toHaveBeenCalled();
});
