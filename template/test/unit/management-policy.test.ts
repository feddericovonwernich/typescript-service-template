import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
  verifyBindings,
  verifyBrokerIdentity,
  verifyNoExtraBindings,
  verifyRetryPolicy,
} from "../../src/adapters/inbound/messaging/policy.ts";
import {
  binding as serviceBinding,
  connection,
  defaultExchangeBinding,
  paths,
  retryQueue as healthyRetryQueue,
  streamQueueFlag,
} from "../contracts/rabbitmq-management.ts";

const managementUrl = "http://guest%40ops:p%3Ass@mgmt.test:15672";
const identityError =
  "RabbitMQ management and AMQP connection identity verification failed";
const retryError = "RabbitMQ retry policy verification failed";
const bindingError =
  "RabbitMQ binding verification failed; coordinate replicas and reconcile service.events bindings before startup";
const primary = "service.orders-api.messages";
const connectionsPath = paths.connections;
const flagsPath = paths.featureFlags;
const retryPath = paths.queue("/", `${primary}.retry`);
const bindingsPath = paths.bindings("/", primary);
const managementOrigin = "http://mgmt.test:15672";

// Each route answers its responses in turn, repeating the last one. A function
// response runs first (to move the clock); a number is an HTTP status.
interface Call {
  url: string;
  init: RequestInit | undefined;
}
type Delayed = () => unknown;
const isDelayed = (value: unknown): value is Delayed =>
  typeof value === "function";

function management(routes: Record<string, unknown[]>) {
  const calls: Call[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: URL | string, init?: RequestInit) => {
      calls.push({ url: String(url), init });
      const responses = routes[new URL(String(url)).pathname];
      if (!responses) return new Response("", { status: 500 });
      let value = responses.length > 1 ? responses.shift() : responses[0];
      if (isDelayed(value)) value = value();
      if (typeof value === "number") return new Response("", { status: value });
      return Response.json(value);
    }),
  );
  return calls;
}
const pathsOf = (calls: Call[]) =>
  calls.map((call) => new URL(call.url).pathname);
const after = (ms: number, value: unknown) => (): unknown => {
  vi.setSystemTime(Date.now() + ms);
  return value;
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(1_000_000);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

test("authenticates with decoded credentials kept out of the URL", async () => {
  const calls = management({ [connectionsPath]: [[connection("svc")]] });
  await verifyBrokerIdentity(managementUrl, "svc", "/");
  expect(calls).toHaveLength(1);
  expect(calls[0]?.url).toBe(managementOrigin + connectionsPath);
  expect(calls[0]?.init?.headers).toEqual({
    authorization: `Basic ${Buffer.from("guest@ops:p:ss").toString("base64")}`,
  });
  expect(calls[0]?.init?.signal).toBeInstanceOf(AbortSignal);
});

test("identity check refuses a missing connection name without asking", async () => {
  const calls = management({ [connectionsPath]: [[connection("")]] });
  await expect(verifyBrokerIdentity(managementUrl, "", "/")).rejects.toThrow(
    identityError,
  );
  expect(calls).toHaveLength(0);
});

test("identity check ignores other connections until its own is visible", async () => {
  const calls = management({
    [connectionsPath]: [
      [
        null,
        1,
        "svc",
        {},
        { client_properties: null },
        { client_properties: "svc" },
        { client_properties: {} },
        connection("other"),
      ],
      [connection("other", "elsewhere"), connection("svc", "orders")],
    ],
  });
  await verifyBrokerIdentity(managementUrl, "svc", "orders");
  expect(calls).toHaveLength(2);
});

test("identity check refuses ambiguous, misplaced or unreadable connections", async () => {
  for (const response of [
    [connection("svc"), connection("svc")],
    [connection("svc", "other")],
    [{ client_properties: { connection_name: "svc" } }],
    {},
    404,
    500,
  ]) {
    const calls = management({ [connectionsPath]: [response] });
    await expect(
      verifyBrokerIdentity(managementUrl, "svc", "/"),
    ).rejects.toThrow(identityError);
    expect(calls).toHaveLength(1);
  }
});

test("identity check waits at most 15 seconds for the connection", async () => {
  let calls = management({ [connectionsPath]: [after(15_000, [])] });
  await expect(verifyBrokerIdentity(managementUrl, "svc", "/")).rejects.toThrow(
    identityError,
  );
  expect(calls).toHaveLength(1);
  calls = management({
    [connectionsPath]: [after(14_999, []), [connection("svc")]],
  });
  await verifyBrokerIdentity(managementUrl, "svc", "/");
  expect(calls).toHaveLength(2);
});

// The healthy answer comes from the checked contract; overrides make the negative cases.
const healthy = healthyRetryQueue(primary);
const queueArguments = healthy.arguments;
const retryPolicy = healthy.effective_policy_definition;
const retryQueue = (
  args: Record<string, unknown> = {},
  policy: Record<string, unknown> = {},
) => ({
  ...healthy,
  arguments: { ...queueArguments, ...args },
  effective_policy_definition: { ...retryPolicy, ...policy },
});
const flags = [{ name: "other", state: "enabled" }, streamQueueFlag];

test("accepts a quorum retry queue under the at-least-once policy", async () => {
  const calls = management({
    [flagsPath]: [flags],
    [retryPath]: [
      retryQueue({
        "x-overflow": "reject-publish",
        "x-dead-letter-strategy": "at-least-once",
      }),
    ],
  });
  await verifyRetryPolicy(managementUrl, "/", "orders-api");
  expect(calls.map((call) => call.url)).toEqual([
    managementOrigin + flagsPath,
    managementOrigin + retryPath,
  ]);
});

test("retry check requires the stream_queue feature flag", async () => {
  for (const response of [
    {},
    [],
    [{ name: "stream_queue", state: "disabled" }],
    [null, "stream_queue", { state: "enabled" }, { name: "stream_queue" }],
    500,
  ]) {
    const calls = management({
      [flagsPath]: [response],
      [retryPath]: [retryQueue()],
    });
    await expect(
      verifyRetryPolicy(managementUrl, "/", "orders-api"),
    ).rejects.toThrow(retryError);
    expect(pathsOf(calls)).toEqual([flagsPath]);
  }
});

test("retry check waits for the queue and for its policy to apply", async () => {
  const calls = management({
    [flagsPath]: [flags],
    [retryPath]: [
      404,
      { arguments: queueArguments, effective_policy_definition: null },
      { arguments: queueArguments },
      retryQueue({}, {}),
    ],
  });
  await verifyRetryPolicy(managementUrl, "/", "orders-api");
  expect(pathsOf(calls)).toEqual([
    flagsPath,
    retryPath,
    retryPath,
    retryPath,
    retryPath,
  ]);
  const empty = management({
    [flagsPath]: [flags],
    [retryPath]: [
      { arguments: queueArguments, effective_policy_definition: {} },
      retryQueue(),
    ],
  });
  await verifyRetryPolicy(managementUrl, "/", "orders-api");
  expect(pathsOf(empty)).toEqual([flagsPath, retryPath, retryPath]);
});

test("retry check refuses a queue that would lose or misroute retries", async () => {
  const queues: unknown[] = [
    null,
    {},
    { arguments: null },
    { arguments: "x" },
    retryQueue({ "x-queue-type": "classic" }),
    retryQueue({ "x-dead-letter-exchange": "dlx" }),
    retryQueue({
      "x-dead-letter-routing-key": "service.orders-api.messages.dead",
    }),
    retryQueue({ "x-overflow": "drop-head" }),
    retryQueue({ "x-dead-letter-strategy": "at-most-once" }),
    { arguments: queueArguments, effective_policy_definition: "policy" },
    retryQueue({}, { "dead-letter-strategy": "at-most-once" }),
    retryQueue({}, { overflow: "drop-head" }),
    retryQueue({}, { "dead-letter-exchange": "dlx" }),
    500,
  ];
  for (const key of Object.keys(queueArguments)) {
    const args = Object.fromEntries(
      Object.entries(queueArguments).filter(([name]) => name !== key),
    );
    queues.push({ arguments: args, effective_policy_definition: retryPolicy });
  }
  for (const key of Object.keys(retryPolicy)) {
    const policy = Object.fromEntries(
      Object.entries(retryPolicy).filter(([name]) => name !== key),
    );
    queues.push({
      arguments: queueArguments,
      effective_policy_definition: policy,
    });
  }
  for (const queue of queues) {
    const calls = management({ [flagsPath]: [flags], [retryPath]: [queue] });
    await expect(
      verifyRetryPolicy(managementUrl, "/", "orders-api"),
    ).rejects.toThrow(retryError);
    expect(pathsOf(calls)).toEqual([flagsPath, retryPath]);
  }
});

test("retry check waits at most 10 seconds", async () => {
  for (const pending of [
    404,
    { arguments: queueArguments },
    { arguments: queueArguments, effective_policy_definition: {} },
  ]) {
    let calls = management({
      [flagsPath]: [flags],
      [retryPath]: [after(10_000, pending)],
    });
    await expect(
      verifyRetryPolicy(managementUrl, "/", "orders-api"),
    ).rejects.toThrow(retryError);
    expect(pathsOf(calls)).toEqual([flagsPath, retryPath]);
    calls = management({
      [flagsPath]: [flags],
      [retryPath]: [after(9_999, pending), retryQueue()],
    });
    await verifyRetryPolicy(managementUrl, "/", "orders-api");
    expect(pathsOf(calls)).toEqual([flagsPath, retryPath, retryPath]);
  }
});

const binding = (key: string, extra: Record<string, unknown> = {}) => ({
  ...serviceBinding(key),
  ...extra,
});
const defaultBinding = defaultExchangeBinding(primary);

test("accepts exactly the configured service.events bindings", async () => {
  const calls = management({
    [bindingsPath]: [
      [defaultBinding, binding("order.created"), binding("payment.*")],
    ],
  });
  await verifyBindings(managementUrl, "/", "orders-api", [
    "order.created",
    "payment.*",
  ]);
  expect(calls.map((call) => call.url)).toEqual([
    managementOrigin + bindingsPath,
  ]);
});

test("waits for every configured binding to appear", async () => {
  const calls = management({
    [bindingsPath]: [
      404,
      [binding("order.created")],
      [binding("order.created"), binding("payment.*")],
    ],
  });
  await verifyBindings(managementUrl, "/", "orders-api", [
    "order.created",
    "payment.*",
  ]);
  expect(calls).toHaveLength(3);
});

test("the pre-declaration check accepts missing bindings but not extra ones", async () => {
  for (const response of [[], [defaultBinding, binding("order.created")]]) {
    const calls = management({ [bindingsPath]: [response] });
    await verifyNoExtraBindings(managementUrl, "/", "orders-api", [
      "order.created",
      "payment.*",
    ]);
    expect(calls).toHaveLength(1);
  }
  management({ [bindingsPath]: [[binding("refund.*")]] });
  await expect(
    verifyNoExtraBindings(managementUrl, "/", "orders-api", ["order.created"]),
  ).rejects.toThrow(bindingError);
});

test("refuses malformed or unexpected bindings", async () => {
  for (const response of [
    {},
    [null],
    ["binding"],
    [{}],
    [{ source: 5 }],
    [binding("refund.*")],
    [{ source: "service.events", arguments: {} }],
    // A routing key that is not a string.
    [binding("order.created", { routing_key: 5 })],
    [binding("order.created", { arguments: { "x-match": "all" } })],
    [binding("order.created", { arguments: null })],
    [binding("order.created", { arguments: [] })],
    [binding("order.created", { arguments: "none" })],
    [{ source: "service.events", routing_key: "order.created" }],
    500,
  ]) {
    const calls = management({ [bindingsPath]: [response] });
    await expect(
      verifyBindings(managementUrl, "/", "orders-api", ["order.created"]),
    ).rejects.toThrow(bindingError);
    expect(calls).toHaveLength(1);
  }
});

test("binding checks wait at most 10 seconds", async () => {
  let calls = management({ [bindingsPath]: [after(10_000, [])] });
  await expect(
    verifyBindings(managementUrl, "/", "orders-api", ["order.created"]),
  ).rejects.toThrow(bindingError);
  expect(calls).toHaveLength(1);
  calls = management({
    [bindingsPath]: [after(9_999, []), [binding("order.created")]],
  });
  await verifyBindings(managementUrl, "/", "orders-api", ["order.created"]);
  expect(calls).toHaveLength(2);
  calls = management({ [bindingsPath]: [after(10_000, 404)] });
  await expect(
    verifyNoExtraBindings(managementUrl, "/", "orders-api", []),
  ).rejects.toThrow(bindingError);
  expect(calls).toHaveLength(1);
});
