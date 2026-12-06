import { test, expect } from "vitest";
import { PostgreSqlContainer } from "@testcontainers/postgresql";
import pg from "pg";
import { readFile } from "node:fs/promises";
import {
  enqueue,
  dispatchOne,
  inInboxTransaction,
} from "../src/adapters/outbound/postgres/messaging.ts";

import {
  queueNames,
  validateEvent,
} from "../src/application/messaging/contract.ts";

test("rejects IDs and types that cannot be represented as AMQP short strings", () => {
  const event = { id: "id", type: "event", payload: Buffer.alloc(0) };
  expect(() => validateEvent({ ...event, id: "bad\0id" })).toThrow();
  expect(() => validateEvent({ ...event, type: "é".repeat(128) })).toThrow();
});
test("service identities match the generator contract", () => {
  expect(queueNames("a".repeat(214)).primary).toBe(
    `service.${"a".repeat(214)}.messages`,
  );
  expect(() => queueNames("a".repeat(215))).toThrow();
  expect(() => queueNames("service_name")).toThrow();
  expect(queueNames("service-name").primary).toBe(
    "service.service-name.messages",
  );
});
test("outbox and inbox follow domain transaction boundaries and recover failed dispatch", async () => {
  const postgres = await new PostgreSqlContainer(
    "postgres:17.2-alpine",
  ).start();
  const pool = new pg.Pool({ connectionString: postgres.getConnectionUri() });
  try {
    await pool.query(
      await readFile(
        new URL("../migrations/001_messaging.sql", import.meta.url),
        "utf8",
      ),
    );
    await pool.query("CREATE TABLE effects (id text PRIMARY KEY)");
    const event = {
      id: "one",
      type: "order.created",
      payload: Buffer.from([255, 0, 128]),
    };
    const client = await pool.connect();
    await client.query("BEGIN");
    await enqueue(client, event);
    await client.query("ROLLBACK");
    client.release();
    expect(
      await dispatchOne(pool, async () => {
        throw new Error("unexpected");
      }),
    ).toBe(false);
    await enqueue(pool, event);
    await expect(
      dispatchOne(pool, async () => {
        throw new Error("broker unavailable");
      }),
    ).rejects.toThrow("broker unavailable");
    let delivered;
    expect(
      await dispatchOne(pool, async (value) => {
        delivered = value;
      }),
    ).toBe(true);
    expect(delivered).toEqual(event);
    expect(await dispatchOne(pool, async () => {})).toBe(false);
    const handler = async (tx, value) => {
      await tx.query("INSERT INTO effects VALUES ($1)", [value.id]);
    };
    await expect(
      inInboxTransaction(pool, event, async (tx, value) => {
        await handler(tx, value);
        throw new Error("rollback");
      }),
    ).rejects.toMatchObject({ cause: { message: "rollback" } });
    await inInboxTransaction(pool, event, handler);
    await inInboxTransaction(pool, event, handler);
    expect((await pool.query("SELECT id FROM effects")).rows).toEqual([
      { id: "one" },
    ]);
  } finally {
    await pool.end();
    await postgres.stop();
  }
}, 120_000);
