import { afterEach, assert, beforeEach, expect, test, vi } from "vitest";
import type { Config } from "../../src/config.ts";
import type { runService } from "../../src/startup.ts";
import type { startTelemetry } from "../../src/telemetry.ts";

// What the mocked collaborators of main.ts saw, and what runService returns.
interface Calls {
  log: string[];
  result: () => Promise<void>;
  env?: NodeJS.ProcessEnv;
  telemetry?: Parameters<typeof startTelemetry>;
  run?: Parameters<typeof runService> | undefined;
  redrive?: Config;
}

// main.ts runs on import, so each test imports a fresh copy with its
// collaborators replaced.
const calls = vi.hoisted((): Calls => ({
  log: [],
  result: async () => undefined,
}));
vi.mock("../../src/config.ts", () => ({
  loadConfig: vi.fn((env: NodeJS.ProcessEnv) => {
    calls.env = env;
    return { otlpEndpoint: "http://otel.test:4318", identity: "orders-api" };
  }),
}));
vi.mock("../../src/telemetry.ts", () => ({
  startTelemetry: vi.fn((...args: Parameters<typeof startTelemetry>) => {
    calls.telemetry = args;
    return {
      shutdown: vi.fn(async () => {
        calls.log.push("shutdown");
      }),
    };
  }),
}));
vi.mock("../../src/startup.ts", () => ({
  runService: vi.fn((...args: Parameters<typeof runService>) => {
    calls.log.push("run");
    calls.run = args;
    return calls.result();
  }),
  redriveDeadLetters: vi.fn(async (config: Config) => {
    calls.log.push("redrive");
    calls.redrive = config;
    return 3;
  }),
}));

const argv = process.argv;
const signals = ["SIGINT", "SIGTERM"] as const;
let signalListeners: Record<
  (typeof signals)[number],
  ReturnType<typeof process.listeners>
>;
beforeEach(() => {
  calls.log = [];
  calls.result = async () => undefined;
  signalListeners = {
    SIGINT: process.listeners("SIGINT"),
    SIGTERM: process.listeners("SIGTERM"),
  };
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.resetModules();
});
afterEach(() => {
  process.argv = argv;
  process.exitCode = undefined;
  for (const name of signals) {
    const before = signalListeners[name];
    for (const listener of process.listeners(name)) {
      if (!before.includes(listener)) process.removeListener(name, listener);
    }
  }
  vi.restoreAllMocks();
});
async function main(args: string[] = []): Promise<void> {
  process.argv = [argv[0] ?? "node", "main.js", ...args];
  await import("../../src/main.ts");
  await vi.waitFor(() => {
    expect(calls.log.at(-1)).toBe("shutdown");
  });
}

test("runs the service with telemetry until a signal stops it", async () => {
  for (const signal of signals) {
    // Set by the pending runService result; an object so a callback can set it.
    const pending: { release?: () => void } = {};
    calls.result = () =>
      new Promise((resolve) => {
        pending.release = () => {
          resolve();
        };
      });
    calls.log = [];
    vi.resetModules();
    const done = main();
    try {
      await vi.waitFor(() => {
        expect(calls.run).toBeDefined();
      });
      assert(calls.run, "runService was called");
      const [config, stop] = calls.run;
      expect(calls.env).toBe(process.env);
      expect(calls.telemetry).toEqual(["http://otel.test:4318", "orders-api"]);
      expect(config).toEqual({
        otlpEndpoint: "http://otel.test:4318",
        identity: "orders-api",
      });
      await vi.waitFor(() => {
        expect(pending.release).toBeDefined();
      });
      expect(stop.aborted).toBe(false);
      process.emit(signal);
      expect(stop.aborted).toBe(true);
    } finally {
      // Settle main() even when an assertion above fails.
      pending.release?.();
      await done.catch(() => undefined);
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
  const failures: [error: unknown, reported: string][] = [
    [new TypeError("secret detail"), "TypeError"],
    ["secret", "unknown error"],
  ];
  for (const [error, reported] of failures) {
    calls.log = [];
    calls.result = async () => {
      throw error;
    };
    vi.resetModules();
    await main();
    await vi.waitFor(() => {
      expect(process.exitCode).toBe(1);
    });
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
  await vi.waitFor(() => {
    expect(process.exitCode).toBe(1);
  });
  expect(console.error).toHaveBeenLastCalledWith(
    "Service failed:",
    'UnroutableMessage: RabbitMQ returned an unroutable message: no queue is bound to routing key "service.orders-api.messages.retry" on the default exchange',
  );
});
