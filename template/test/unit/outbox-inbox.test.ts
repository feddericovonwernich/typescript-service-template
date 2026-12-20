import type { Pool, PoolClient } from "pg";
import { assert, expect, test, vi } from "vitest";
import {
  dispatchOne,
  enqueue,
  inInboxTransaction,
} from "../../src/adapters/outbound/postgres/messaging.ts";
import type { EventMessage } from "../../src/application/messaging/contract.ts";
import { HandlerFailure } from "../../src/application/messaging/ports.ts";
import { sql } from "../contracts/postgres.ts";

const payload = Buffer.from("event bytes");
const event: EventMessage = { id: "m-1", type: "order.created", payload };
const select = sql.nextUnsent;
const claim = sql.claimInbox;

// answer(text) gives each query's result; throwing from it fails that query.
interface Answer {
  rows?: unknown[];
  rowCount?: number;
}
type Publish = (event: EventMessage) => Promise<void>;
type Handler = (client: PoolClient, event: EventMessage) => Promise<void>;

function database(
  answer: (text: string) => Answer = () => ({ rows: [], rowCount: 0 }),
) {
  const log: unknown[][] = [];
  // The adapters only query, release and connect, with text and params.
  const client = {
    query: vi.fn(async (text: string, params?: unknown[]) => {
      log.push(params === undefined ? [text] : [text, params]);
      return answer(text);
    }),
    release: vi.fn(() => {
      log.push(["release"]);
    }),
  } as unknown as PoolClient;
  const pool = { connect: vi.fn(async () => client) } as unknown as Pool;
  return { log, client, pool };
}

test("enqueue writes a validated event to the outbox", async () => {
  const { log, client } = database();
  await enqueue(client, event);
  expect(log).toEqual([[sql.enqueue, ["m-1", "order.created", payload]]]);
  await expect(enqueue(client, { ...event, type: "order.*" })).rejects.toThrow(
    "Event type must be a concrete topic",
  );
  expect(log).toHaveLength(1);
});

test("dispatch commits and reports when the outbox is empty", async () => {
  const { log, pool } = database();
  const publish = vi.fn<Publish>();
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
  const publish = vi.fn<Publish>(async (published) => {
    log.push(["publish", published]);
  });
  await expect(dispatchOne(pool, publish)).resolves.toBe(true);
  expect(log).toEqual([
    ["BEGIN"],
    [select],
    ["publish", event],
    [sql.markSent, ["m-1"]],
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
  const handler = vi.fn<Handler>(async (handlerClient, received) => {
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
  const handler = vi.fn<Handler>();
  await inInboxTransaction(pool, event, handler);
  expect(handler).not.toHaveBeenCalled();
  expect(log).toEqual([["BEGIN"], [claim, ["m-1"]], ["COMMIT"], ["release"]]);
});

test("a handler error becomes a HandlerFailure and rolls back", async () => {
  const { log, pool } = database(() => ({ rows: [], rowCount: 1 }));
  const cause = new Error("domain rule");
  const failure = await inInboxTransaction(pool, event, async () => {
    throw cause;
  }).catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(HandlerFailure);
  assert(failure instanceof HandlerFailure);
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
  await expect(inInboxTransaction(pool, event, vi.fn<Handler>())).rejects.toBe(
    error,
  );
  expect(log).toEqual([["BEGIN"], [claim, ["m-1"]], ["ROLLBACK"], ["release"]]);
});
