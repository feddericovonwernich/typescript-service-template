import { EventEmitter } from "node:events";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { sql } from "../contracts/postgres.mjs";
import {
  binding,
  connection as visibleConnection,
  paths,
  retryQueue,
  streamQueueFlag,
} from "../contracts/rabbitmq-management.mjs";

// startup.ts wires real clients together; these fakes stand in for RabbitMQ,
// Postgres, the migration runner and the HTTP app so the wiring runs in-process.
const state = vi.hoisted(() => ({}));
vi.mock("amqplib", () => ({
  connect: vi.fn((...args) => state.connect(...args)),
}));
vi.mock("node-pg-migrate", () => ({
  runner: vi.fn(async (options) => state.log.push(["migrate", options])),
}));
vi.mock("pg", () => {
  const Pool = vi.fn(function Pool(options) {
    state.log.push(["pool", options]);
    return state.pool;
  });
  return { default: { Pool }, Pool };
});
vi.mock("../../src/app.ts", () => ({
  createApp: vi.fn((readiness) => {
    state.readiness = readiness;
    return {
      listen: vi.fn(async (options) => state.log.push(["listen", options])),
      close: vi.fn(async () => state.log.push(["app.close"])),
    };
  }),
}));
const { redriveDeadLetters, runService } = await import("../../src/startup.ts");

const config = {
  host: "127.0.0.1",
  port: 8080,
  identity: "orders-api",
  eventBindings: ["order.created"],
  databaseUrl: "postgres://db.test/service",
  rabbitmqUrl: "amqp://mq.test",
  rabbitmqVhost: "/",
  rabbitmqManagementUrl: "http://guest:guest@mgmt.test:15672",
  otlpEndpoint: "http://otel.test:4318",
};
const primary = "service.orders-api.messages";

class FakeChannel extends EventEmitter {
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

let channel;
let connection;
beforeEach(() => {
  const log = [];
  state.log = log;
  channel = new FakeChannel(log);
  connection = new EventEmitter();
  connection.createConfirmChannel = vi.fn(async () => channel);
  connection.close = vi.fn(async () => {
    log.push(["connection.close"]);
    connection.emit("close");
  });
  state.connect = async (url, options) => {
    log.push(["connect", url]);
    state.connectionName = options.clientProperties.connection_name;
    return connection;
  };
  state.outbox = [];
  state.bindings = [binding("order.created")];
  const client = {
    query: vi.fn(async (text) => {
      if (text === sql.nextUnsent) {
        const row = state.outbox.shift();
        return { rows: row ? [row] : [] };
      }
      return { rows: [], rowCount: 1 };
    }),
    release: vi.fn(),
  };
  state.pool = {
    query: vi.fn(async (text) => log.push(["pool.query", text])),
    connect: vi.fn(async () => client),
    end: vi.fn(async () => log.push(["pool.end"])),
  };
  const routes = {
    [paths.connections]: () => [visibleConnection(state.connectionName)],
    [paths.featureFlags]: () => [streamQueueFlag],
    [paths.queue("/", `${primary}.retry`)]: () => retryQueue(primary),
    [paths.bindings("/", primary)]: () => state.bindings,
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url) =>
      Response.json(routes[new URL(String(url)).pathname]()),
    ),
  );
  vi.spyOn(console, "error").mockImplementation(() => {});
});
// A test that fails mid-run must not leave its service running into later
// tests (or later mutants, under Stryker): stop it and wait briefly.
const services = [];
const within = (promise, ms = 2000) => {
  let timer;
  const timeout = new Promise((_resolve, reject) => {
    timer = setTimeout(
      () => reject(new Error(`still pending after ${ms} ms`)),
      ms,
    );
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
};
afterEach(async () => {
  const stuck = [];
  for (const service of services.splice(0)) {
    service.stop.abort();
    await within(service.running).catch((error) => {
      if (error.message.startsWith("still pending")) stuck.push(error);
    });
  }
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  // Fail the test that left a service running, not whichever test runs next.
  if (stuck.length) throw new Error("a service did not stop when aborted");
});
const names = (entries) => entries.map((entry) => entry[0]);
const deadLetter = (id) => ({
  content: Buffer.from(id),
  fields: {},
  properties: {
    messageId: id,
    type: "order.created",
    headers: { "x-service-retry-count": 3 },
  },
});

test("redrive declares the topology, moves every dead letter and closes the broker", async () => {
  channel.dead.push(deadLetter("m-1"), deadLetter("m-2"));
  await expect(redriveDeadLetters(config)).resolves.toBe(2);
  expect(state.connectionName).toMatch(
    /^service-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
  );
  expect(state.log[0]).toEqual(["connect", "amqp://mq.test"]);
  expect(state.log.filter((entry) => entry[0] === "publish")).toEqual([
    ["publish", "", primary, "m-1"],
    ["publish", "", primary, "m-2"],
  ]);
  expect(names(state.log).slice(-2)).toEqual([
    "channel.close",
    "connection.close",
  ]);
  expect(names(state.log)).toContain("bindQueue");
});

test("a broker that fails verification is closed before the error surfaces", async () => {
  state.bindings = [binding("refund.*")];
  await expect(redriveDeadLetters(config)).rejects.toThrow(
    "RabbitMQ binding verification failed",
  );
  expect(names(state.log)).not.toContain("bindQueue");
  expect(names(state.log).at(-1)).toBe("connection.close");
  expect(channel.close).not.toHaveBeenCalled();
});

test("broker errors are logged without details", async () => {
  await redriveDeadLetters(config);
  connection.emit("error", new Error("secret"));
  channel.emit("error", new Error("secret"));
  expect(console.error.mock.calls).toEqual([
    ["RabbitMQ connection error"],
    ["RabbitMQ channel error"],
  ]);
});

test("every resource is closed even when closing one fails", async () => {
  const first = new Error("channel close failed");
  const second = new Error("connection close failed");
  channel.close.mockRejectedValueOnce(first);
  connection.close.mockRejectedValueOnce(second);
  const error = await redriveDeadLetters(config).catch((caught) => caught);
  expect(error).toBeInstanceOf(AggregateError);
  expect(error.message).toBe("Resource shutdown failed");
  expect(error.errors).toEqual([first, second]);
});

test("an already stopped service does nothing", async () => {
  const stop = new AbortController();
  stop.abort();
  await runService(config, stop.signal);
  expect(state.log).toEqual([]);
});

async function started(consumer) {
  const stop = new AbortController();
  const running = runService(config, stop.signal, consumer);
  running.catch(() => {});
  services.push({ stop, running });
  await vi.waitFor(() => expect(names(state.log)).toContain("listen"));
  return { stop, running };
}

test("migrates, serves, dispatches the outbox and shuts down in order", async () => {
  state.outbox.push({
    id: "m-1",
    event_type: "order.created",
    payload: Buffer.from("bytes"),
  });
  const { stop, running } = await started();
  const [migrate, pool] = state.log;
  expect(migrate[0]).toBe("migrate");
  expect(migrate[1]).toEqual({
    databaseUrl: config.databaseUrl,
    dir: expect.stringMatching(/\/migrations$/),
    direction: "up",
    migrationsTable: "service_migrations",
    advisoryLockMode: "wait",
  });
  expect(pool).toEqual(["pool", { connectionString: config.databaseUrl }]);
  expect(state.log[2]).toEqual(["pool.query", sql.readiness]);
  expect(state.log.find((entry) => entry[0] === "listen")).toEqual([
    "listen",
    { host: "127.0.0.1", port: 8080 },
  ]);
  await vi.waitFor(() =>
    expect(state.log).toContainEqual([
      "publish",
      "service.events",
      "order.created",
      "bytes",
    ]),
  );
  await new Promise((resolve) => setTimeout(resolve, 300));
  expect(state.pool.connect.mock.calls.length).toBeLessThanOrEqual(2);
  state.log.length = 0;
  stop.abort();
  await within(running);
  expect(state.log).toEqual([
    ["app.close"],
    ["channel.close"],
    ["connection.close"],
    ["pool.end"],
  ]);
});

test("readiness checks the database and the primary queue", async () => {
  const { stop, running } = await started();
  state.log.length = 0;
  await state.readiness();
  expect(state.log).toEqual([
    ["pool.query", sql.readiness],
    ["checkQueue", primary],
  ]);
  channel.checkQueue.mockRejectedValueOnce(new Error("missing"));
  await expect(state.readiness()).rejects.toThrow("missing");
  stop.abort();
  await within(running);
});

test("broker failures stop the service", async () => {
  for (const [emitter, event, message] of [
    [() => connection, "error", "RabbitMQ connection failed"],
    [() => connection, "close", "RabbitMQ connection closed"],
    [() => channel, "error", "RabbitMQ channel failed"],
    [() => channel, "close", "RabbitMQ channel closed"],
  ]) {
    const { running } = await started();
    emitter().emit(event, new Error("secret"));
    await expect(within(running)).rejects.toThrow(message);
    expect(names(state.log).slice(-1)).toEqual(["pool.end"]);
    state.log.length = 0;
  }
});

test("a failing outbox worker stops the service", async () => {
  const error = new Error("database down");
  state.pool.connect.mockRejectedValue(error);
  const { running } = await started();
  await expect(within(running)).rejects.toBe(error);
});

test("an unroutable event waits in the outbox while the service keeps running", async () => {
  const row = { id: "m-1", event_type: "new.type", payload: Buffer.from("x") };
  state.outbox.push(row, row); // the first attempt rolls back
  channel.returnNext = true;
  const { stop, running } = await started();
  await vi.waitFor(() => expect(channel.publish).toHaveBeenCalledTimes(2), {
    timeout: 3000,
  });
  expect(console.error.mock.calls[0][0]).toMatch(
    /^Outbox event m-1 is waiting: .*"new\.type"/,
  );
  stop.abort();
  await within(running);
});

test("consumes through the inbox with the bound unit of work", async () => {
  const handled = [];
  const consumer = {
    bindUnitOfWork: (client) => ({ client }),
    handler: {
      handle: vi.fn(async (event, unitOfWork) => {
        handled.push([event.id, typeof unitOfWork.client.query]);
        if (event.id !== "ok") throw new Error("domain");
      }),
    },
  };
  const { stop, running } = await started(consumer);
  expect(channel.prefetch).toHaveBeenCalledWith(1);
  expect(channel.consume.mock.calls[0][0]).toBe(primary);
  const message = (id, headers = {}) => ({
    content: Buffer.from("bytes"),
    fields: {},
    properties: { messageId: id, type: "order.created", headers },
  });
  channel.deliver(message("ok"));
  await vi.waitFor(() => expect(channel.ack).toHaveBeenCalledOnce());
  channel.deliver(message("fail"));
  await vi.waitFor(() => expect(channel.ack).toHaveBeenCalledTimes(2));
  expect(handled).toEqual([
    ["ok", "function"],
    ["fail", "function"],
  ]);
  expect(console.error).toHaveBeenCalledWith(
    "Message handler failed; delivery will be retried or dead-lettered",
  );
  expect(state.log).toContainEqual([
    "publish",
    "",
    `${primary}.retry`,
    "bytes",
  ]);
  channel.deliver(message("last", { "x-service-retry-count": 3 }));
  await vi.waitFor(() => expect(channel.ack).toHaveBeenCalledTimes(3));
  expect(state.log).toContainEqual(["publish", "", `${primary}.dead`, "bytes"]);
  expect(handled.at(-1)).toEqual(["last", "function"]);
  stop.abort();
  await within(running);
});

test("a cancelled consumer stops the service", async () => {
  const consumer = {
    bindUnitOfWork: () => ({}),
    handler: { handle: async () => {} },
  };
  const { running } = await started(consumer);
  expect(channel.consume).toHaveBeenCalledOnce();
  channel.deliver(null);
  await expect(within(running)).rejects.toThrow("RabbitMQ consumer failed");
});

test("an unroutable dead-letter publish stops the service and names the queue", async () => {
  const fail = async () => Promise.reject(new Error("domain"));
  const consumer = { bindUnitOfWork: () => ({}), handler: { handle: fail } };
  const { running } = await started(consumer);
  channel.returnNext = true;
  channel.deliver(deadLetter("m-1")); // its last retry: to the dead letters
  await expect(within(running)).rejects.toThrow(
    `routing key "${primary}.dead" on the default exchange`,
  );
});
