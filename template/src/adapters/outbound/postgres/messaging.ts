import type { Pool, PoolClient } from "pg";
import {
  type EventMessage,
  validateEvent,
} from "../../../application/messaging/contract.js";
import { HandlerFailure } from "../../../application/messaging/ports.js";

export async function enqueue(
  client: Pick<PoolClient, "query">,
  event: EventMessage,
): Promise<void> {
  validateEvent(event);
  await client.query(
    "INSERT INTO message_outbox (id, event_type, payload) VALUES ($1, $2, $3)",
    [event.id, event.type, event.payload],
  );
}

export async function dispatchOne(
  pool: Pool,
  publish: (event: EventMessage) => Promise<void>,
): Promise<boolean> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await client.query<{
      id: string;
      event_type: string;
      payload: Buffer;
    }>(
      "SELECT id, event_type, payload FROM message_outbox WHERE sent_at IS NULL ORDER BY created_at, id FOR UPDATE SKIP LOCKED LIMIT 1",
    );
    const row = result.rows[0];
    if (!row) {
      await client.query("COMMIT");
      return false;
    }
    await publish({ id: row.id, type: row.event_type, payload: row.payload });
    await client.query(
      "UPDATE message_outbox SET sent_at = now() WHERE id = $1",
      [row.id],
    );
    await client.query("COMMIT");
    return true;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export async function inInboxTransaction(
  pool: Pool,
  event: EventMessage,
  handler: (client: PoolClient, event: EventMessage) => Promise<void>,
): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const claim = await client.query(
      "INSERT INTO message_inbox (id) VALUES ($1) ON CONFLICT DO NOTHING RETURNING id",
      [event.id],
    );
    if ((claim.rowCount ?? 0) > 0) {
      try {
        await handler(client, event);
      } catch (error) {
        throw new HandlerFailure(error);
      }
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}
