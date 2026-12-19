// What the fast tests assume about PostgreSQL. Tests in test/unit/ expect the adapters to send
// exactly these statements to their fake pg client; test/postgres-messaging.test.mjs prepares each
// one against the real, migrated schema. Change a statement here and in the adapter together.
export const sql = {
  enqueue:
    "INSERT INTO message_outbox (id, event_type, payload) VALUES ($1, $2, $3)",
  nextUnsent:
    "SELECT id, event_type, payload FROM message_outbox WHERE sent_at IS NULL ORDER BY created_at, id FOR UPDATE SKIP LOCKED LIMIT 1",
  markSent: "UPDATE message_outbox SET sent_at = now() WHERE id = $1",
  claimInbox:
    "INSERT INTO message_inbox (id) VALUES ($1) ON CONFLICT DO NOTHING RETURNING id",
  readiness: "SELECT 1",
};
