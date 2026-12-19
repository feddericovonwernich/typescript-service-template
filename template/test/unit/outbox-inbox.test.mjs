import { expect, test, vi } from "vitest";
import {
  dispatchOne,
  enqueue,
  inInboxTransaction,
} from "../../src/adapters/outbound/postgres/messaging.ts";
import { HandlerFailure } from "../../src/application/messaging/ports.ts";

const payload = Buffer.from("event bytes");
const event = { id: "m-1", type: "order.created", payload };
const select =
  "SELECT id, event_type, payload FROM message_outbox WHERE sent_at IS NULL ORDER BY created_at, id FOR UPDATE SKIP LOCKED LIMIT 1";
const claim =
  "INSERT INTO message_inbox (id) VALUES ($1) ON CONFLICT DO NOTHING RETURNING id";

// answer(text) gives each query's result; throwing from it fails that query.
function database(answer = () => ({ rows: [], rowCount: 0 })) {
  const log = [];
  const client = {
    query: vi.fn(async (text, params) => {
      log.push(params === undefined ? [text] : [text, params]);
      return answer(text);
    }),
    release: vi.fn(() => log.push(["release"])),
  };
  return { log, client, pool: { connect: vi.fn(async () => client) } };
}

test("enqueue writes a validated event to the outbox", async () => {
  const { log, client } = database();
  await enqueue(client, event);
  expect(log).toEqual([
    [
      "INSERT INTO message_outbox (id, event_type, payload) VALUES ($1, $2, $3)",
      ["m-1", "order.created", payload],
    ],
  ]);
  await expect(enqueue(client, { ...event, type: "order.*" })).rejects.toThrow(
    "Event type must be a concrete topic",
  );
  expect(log).toHaveLength(1);
});

test("dispatch commits and reports when the outbox is empty", async () => {
  const { log, pool } = database();
  const publish = vi.fn();
  await expect(dispatchOne(pool, publish)).resolves.toBe(false);
  expect(publish).not.toHaveBeenCalled();
  expect(log).toEqual([["BEGIN"], [select], ["COMMIT"], ["release"]]);
});

test("dispatch publishes the oldest unsent row and marks it sent", async () => {
  const { log, pool } = database((text) =>
    text === select
      ? {
          rows: [{ id: "m-1", event_type: "order.created", payload }],
          rowCount: 1,
        }
      : { rows: [], rowCount: 1 },
  );
  const publish = vi.fn(async (published) => log.push(["publish", published]));
  await expect(dispatchOne(pool, publish)).resolves.toBe(true);
  expect(log).toEqual([
    ["BEGIN"],
    [select],
    ["publish", event],
    ["UPDATE message_outbox SET sent_at = now() WHERE id = $1", ["m-1"]],
    ["COMMIT"],
    ["release"],
  ]);
});

test("a failed publish rolls the dispatch back", async () => {
  const { log, pool } = database((text) =>
    text === select
      ? { rows: [{ id: "m-1", event_type: "order.created", payload }] }
      : {},
  );
  const error = new Error("broker down");
  await expect(
    dispatchOne(pool, async () => {
      throw error;
    }),
  ).rejects.toBe(error);
  expect(log).toEqual([["BEGIN"], [select], ["ROLLBACK"], ["release"]]);
});

test("the inbox runs the handler once per event ID in one transaction", async () => {
  const { log, client, pool } = database((text) => ({
    rows: [],
    rowCount: text === claim ? 1 : 0,
  }));
  const handler = vi.fn(async (handlerClient, received) => {
    expect(handlerClient).toBe(client);
    log.push(["handle", received]);
  });
  await inInboxTransaction(pool, event, handler);
  expect(log).toEqual([
    ["BEGIN"],
    [claim, ["m-1"]],
    ["handle", event],
    ["COMMIT"],
    ["release"],
  ]);
});

test("an already-claimed event commits without running the handler", async () => {
  const { log, pool } = database(() => ({ rows: [], rowCount: 0 }));
  const handler = vi.fn();
  await inInboxTransaction(pool, event, handler);
  expect(handler).not.toHaveBeenCalled();
  expect(log).toEqual([["BEGIN"], [claim, ["m-1"]], ["COMMIT"], ["release"]]);
});

test("a handler error becomes a HandlerFailure and rolls back", async () => {
  const { log, pool } = database(() => ({ rows: [], rowCount: 1 }));
  const cause = new Error("domain rule");
  const failure = await inInboxTransaction(pool, event, async () => {
    throw cause;
  }).catch((error) => error);
  expect(failure).toBeInstanceOf(HandlerFailure);
  expect(failure.message).toBe("Message handler failed");
  expect(failure.cause).toBe(cause);
  expect(log).toEqual([["BEGIN"], [claim, ["m-1"]], ["ROLLBACK"], ["release"]]);
});

test("a database error in the inbox is not a handler failure", async () => {
  const error = new Error("connection lost");
  const { log, pool } = database((text) => {
    if (text === claim) throw error;
    return {};
  });
  await expect(inInboxTransaction(pool, event, vi.fn())).rejects.toBe(error);
  expect(log).toEqual([["BEGIN"], [claim, ["m-1"]], ["ROLLBACK"], ["release"]]);
});
