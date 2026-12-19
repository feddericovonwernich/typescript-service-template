# ADR-008: Legacy Rust queue state moves to the owning service's queues; pending outbox rows wait for bindings

- **Status:** Accepted
- **Date:** 2026-12-18

## Context
Before rust-service-template `f831012`, a Rust service used the fixed queues `service.messages`, `service.messages.retry` (1-second TTL back to the primary) and `service.messages.dead`, and an `outbox_messages` table. The shared contract replaces those with the `service.events` exchange and per-service queues. The contract only said to quiesce, "explicitly resolve" each kind of state, and then retire the old topology, and that procedure had never been tested with populated state (#16).

The two kinds of state differ:
- **Messages in the legacy queues** were already dispatched to the legacy service's own consumer.
- **Pending outbox rows** were never dispatched. The current Rust template uses the same `outbox_messages` table (its migration file is unchanged since `6d0a315`), so when it starts it publishes them to `service.events` by topic.

## Options
- **Republish queued messages to `service.events` by type.** This would deliver copies to every service now bound to that type. That reinterprets messages that were addressed to one consumer, which the contract forbids.
- **Move queued messages unchanged into the owning service's new queues.** Primary and retry messages go to `service.<identity>.messages`, keeping their retry count. Dead letters go to `service.<identity>.messages.dead` as they are, including messages without an ID, which the legacy consumer dead-lettered raw.
- **Rewrite pending outbox rows,** or copy them into new rows. That is unnecessary because the table is the same, and it risks a second copy.

## Decision
Move queued messages to the owning service's queues, and leave outbox rows to the current Rust dispatcher. Before the current service starts, refuse while any pending topic has no subscriber binding on `service.events`. Otherwise the publish would be unroutable: the row stays pending, the dispatcher fails, and no subscriber exists to receive it.

The procedure is code in `interop/legacy-migration/migrate.mjs`:
- `checkLegacyOutbox` checks pending topics against the exchange's bindings.
- `migrateLegacyQueues` refuses while a legacy queue has a consumer, or while the target queues do not exist.
- Each message is acknowledged on the legacy side only after the broker confirms and routes its unchanged copy (ID, type, headers, bytes).
- A primary or retry message without an ID or type stops the run and is left in place.
- The legacy queues are retired only when empty and idle, retry first.

`interop/legacy-migration/run.sh` tests the procedure end to end:
- The legacy state is produced by the real legacy code (`6d0a315`): queued, retried and dead-lettered messages, a raw message without an ID, and pending outbox rows.
- The current Rust template then dispatches the outbox and consumes the migrated queue.
- TypeScript subscribers receive the outbox events.

## Consequences
- Migration is verified, but like `interop/run.sh` it is not run in CI. It needs a Rust toolchain or the pinned Rust tools image (`MIGRATION_CARGO`). The legacy code no longer changes, so the main risk of drift is the current Rust template.
- A crash after a confirmed copy and before the legacy acknowledgement duplicates that message; consumers already deduplicate by ID. Running the migration again continues where it stopped.
- The procedure covers one service per run. Each legacy service is migrated by its own run with its own identity.
- Evidence from 2026-12-18, typescript-service-template `ab45514` and rust-service-template `3aaa61e`:
  - The run passed.
  - These sabotaged variants failed it: dropping headers on the move, skipping the dead-letter queue (the retire step refuses), and skipping the binding for one pending topic (the current Rust dispatcher fails with "unroutable").
