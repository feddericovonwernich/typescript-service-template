CREATE TABLE IF NOT EXISTS message_outbox (
  id text PRIMARY KEY,
  event_type text NOT NULL,
  payload bytea NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  sent_at timestamptz
);
CREATE INDEX IF NOT EXISTS message_outbox_pending ON message_outbox (created_at, id) WHERE sent_at IS NULL;
CREATE TABLE IF NOT EXISTS message_inbox (
  id text PRIMARY KEY,
  received_at timestamptz NOT NULL DEFAULT now()
);
