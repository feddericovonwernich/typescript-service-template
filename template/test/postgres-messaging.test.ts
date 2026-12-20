import { test, expect } from "vitest";
import { PostgreSqlContainer } from "@testcontainers/postgresql";
import pg, { type PoolClient } from "pg";
import { readFile } from "node:fs/promises";
import {
  enqueue,
  dispatchOne,
  inInboxTransaction,
} from "../src/adapters/outbound/postgres/messaging.ts";
import type { EventMessage } from "../src/application/messaging/contract.ts";
import { sql } from "./contracts/postgres.ts";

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
    // Every statement the fast tests expect the adapters to send is valid
    // against the migrated schema (PREPARE resolves tables, columns and types).
    expect(Object.keys(sql).length).toBeGreaterThan(0);
    for (const [name, text] of Object.entries(sql)) {
      await pool.query(`PREPARE parity_${name} AS ${text}`);
      await pool.query(`DEALLOCATE parity_${name}`);
    }
    await expect(
      pool.query("PREPARE parity_broken AS SELECT missing FROM message_outbox"),
    ).rejects.toThrow("missing");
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
    let delivered: EventMessage | undefined;
    expect(
      await dispatchOne(pool, async (value) => {
        delivered = value;
      }),
    ).toBe(true);
    expect(delivered).toEqual(event);
    expect(await dispatchOne(pool, async () => undefined)).toBe(false);
    const handler = async (
      tx: PoolClient,
      value: EventMessage,
    ): Promise<void> => {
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
