import { afterEach, beforeEach, expect, test, vi } from "vitest";

// main.ts runs on import, so each test imports a fresh copy with its
// collaborators replaced.
const calls = vi.hoisted(() => ({}));
vi.mock("../../src/config.ts", () => ({
  loadConfig: vi.fn((env) => {
    calls.env = env;
    return { otlpEndpoint: "http://otel.test:4318", identity: "orders-api" };
  }),
}));
vi.mock("../../src/telemetry.ts", () => ({
  startTelemetry: vi.fn((...args) => {
    calls.telemetry = args;
    return { shutdown: vi.fn(async () => calls.log.push("shutdown")) };
  }),
}));
vi.mock("../../src/startup.ts", () => ({
  runService: vi.fn((...args) => {
    calls.log.push("run");
    calls.run = args;
    return calls.result();
  }),
  redriveDeadLetters: vi.fn(async (config) => {
    calls.log.push("redrive");
    calls.redrive = config;
    return 3;
  }),
}));

const argv = process.argv;
let signalListeners;
beforeEach(() => {
  calls.log = [];
  calls.result = async () => {};
  signalListeners = {
    SIGINT: process.listeners("SIGINT"),
    SIGTERM: process.listeners("SIGTERM"),
  };
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.resetModules();
});
afterEach(() => {
  process.argv = argv;
  process.exitCode = undefined;
  for (const [name, before] of Object.entries(signalListeners)) {
    for (const listener of process.listeners(name)) {
      if (!before.includes(listener)) process.removeListener(name, listener);
    }
  }
  vi.restoreAllMocks();
});
async function main(args = []) {
  process.argv = [argv[0], "main.js", ...args];
  await import("../../src/main.ts");
  await vi.waitFor(() => expect(calls.log.at(-1)).toBe("shutdown"));
}

test("runs the service with telemetry until a signal stops it", async () => {
  for (const signal of ["SIGINT", "SIGTERM"]) {
    let release;
    calls.result = () => new Promise((resolve) => (release = resolve));
    calls.log = [];
    vi.resetModules();
    const done = main();
    try {
      await vi.waitFor(() => expect(calls.run).toBeDefined());
      const [config, stop] = calls.run;
      expect(calls.env).toBe(process.env);
      expect(calls.telemetry).toEqual(["http://otel.test:4318", "orders-api"]);
      expect(config).toEqual({
        otlpEndpoint: "http://otel.test:4318",
        identity: "orders-api",
      });
      await vi.waitFor(() => expect(release).toBeDefined());
      expect(stop.aborted).toBe(false);
      process.emit(signal);
      expect(stop.aborted).toBe(true);
    } finally {
      // Settle main() even when an assertion above fails.
      release?.();
      await done.catch(() => {});
    }
    expect(calls.log).toEqual(["run", "shutdown"]);
    expect(process.exitCode).toBeUndefined();
    calls.run = undefined;
  }
});

test("redrives dead letters instead of serving when asked", async () => {
  await main(["--redrive-dead-letters"]);
  expect(calls.log).toEqual(["redrive", "shutdown"]);
  expect(calls.redrive).toEqual({
    otlpEndpoint: "http://otel.test:4318",
    identity: "orders-api",
  });
  expect(console.log).toHaveBeenCalledWith("Redrove 3 dead-letter messages");
});

test("a failure is reported by name only and sets the exit code", async () => {
  for (const [error, reported] of [
    [new TypeError("secret detail"), "TypeError"],
    ["secret", "unknown error"],
  ]) {
    calls.log = [];
    calls.result = async () => {
      throw error;
    };
    vi.resetModules();
    await main();
    await vi.waitFor(() => expect(process.exitCode).toBe(1));
    expect(console.error).toHaveBeenLastCalledWith("Service failed:", reported);
    process.exitCode = undefined;
  }
});

test("an unroutable message is reported with its routing key", async () => {
  const { UnroutableMessage } =
    await import("../../src/adapters/outbound/rabbitmq/messaging.ts");
  calls.result = async () => {
    throw new UnroutableMessage("", "service.orders-api.messages.retry", "m-1");
  };
  await main();
  await vi.waitFor(() => expect(process.exitCode).toBe(1));
  expect(console.error).toHaveBeenLastCalledWith(
    "Service failed:",
    'UnroutableMessage: RabbitMQ returned an unroutable message: no queue is bound to routing key "service.orders-api.messages.retry" on the default exchange',
  );
});
