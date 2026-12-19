# ADR-008: Migrating legacy Rust messaging state

- **Status:** Accepted
- **Date:** 2026-12-18

## Context
Before rust-service-template `f831012`, Rust services used three fixed queues and an outbox table:
- `service.messages`, which every legacy service on the virtual host published to and consumed from with `basic.get`;
- `service.messages.retry`, a classic queue whose one-second TTL returns messages to `service.messages`;
- `service.messages.dead`;
- an `outbox_messages` table.

The shared contract replaces the queues with the `service.events` exchange and per-service queues. The contract only said to quiesce, "explicitly resolve" each kind of state, and retire the old topology. That procedure had never been tested with populated state (#16).

The state comes in two kinds:
- **Messages in the legacy queues** were already dispatched to whichever legacy consumer took them.
- **Pending outbox rows** were not. The current Rust template keeps the same `outbox_messages` table (its migration file is unchanged since `6d0a315`), so it publishes them to `service.events` by topic as soon as it starts.

## Options
- **Queued messages:**
  - *Republish to `service.events` by type.* That would hand already-dispatched messages to every service now bound to the type, which reinterprets them.
  - *Move them unchanged to one service's new queues.* The legacy queues record no owner, so this is only correct when exactly one legacy service used the virtual host. That is the case for a generated service with its own broker or virtual host.
- **Pending rows:**
  - *Deliver them to the old owner, as legacy dispatch would have.* This keeps legacy semantics, but needs a dispatcher the current release does not have.
  - *Let them become new-topology events.* The contract already allows this once subscriber bindings are identified.

## Decision
- **Queued messages** move to the confirmed owner's queues: primary and retry messages to `service.<identity>.messages`, dead letters to `service.<identity>.messages.dead`. The caller must confirm with `soleLegacyService: true` that exactly one legacy service used the virtual host. Otherwise ownership is resolved by hand.
- **Pending rows become new-topology events**, published by the current Rust dispatcher to the services bound to their topic. A pending row's audience therefore changes from the legacy consumers to the current subscribers. That is intended. If a legacy crash after publishing left a row both queued and pending, the owner gets both copies and its inbox applies the message once, while subscribers get it once from the row.
- **The procedure is code** in `interop/legacy-migration/migrate.mjs`:
  - `checkLegacyOutbox` refuses pending rows that break the current envelope rules (ID and type at most 255 bytes, no NUL, no `*` or `#` in the type), or whose topic matches no binding.
  - `migrateLegacyQueues` refuses while a target queue is missing, or while a legacy queue has a consumer or unacknowledged deliveries. The legacy consumer used `basic.get`, which only the management statistics show, so it waits one statistics interval first (5 s by default).
  - It stops on a primary or retry message that breaks the envelope rules, and on any message with `CC`/`BCC` headers, which the broker would act on. The message is left in place.
  - It acknowledges each legacy message only after the broker confirms and routes the copy.
  - It retires the legacy queues only when empty and idle, retry first.
- **The test** is `interop/legacy-migration/run.sh`:
  - It produces the legacy state with the real legacy code (`6d0a315`).
  - It also adds a row that is both queued and pending, a message still waiting in the retry queue, and one message per refusal.
  - It then runs the current Rust template's dispatcher and consumer, plus TypeScript subscribers.
  - It checks what arrived in each queue and which effects were applied.

## Consequences
- **What a copy preserves:** the message ID, type, bytes and AMQP properties. Header values stay equal but are re-encoded by amqplib: integers can change width (the legacy `LongUInt` retry count arrives as a smaller integer type, which the current Rust and TypeScript consumers accept), and long-string headers must be UTF-8. Legacy services only set `x-service-retry-count`.
- **Duplicates:** a crash between a confirmed copy and the legacy acknowledgement duplicates that message. Consumers deduplicate by ID, and running the migration again continues where it stopped.
- **The quiescence check is a backstop.** Statistics can be stale within one interval, so the real precondition is a stopped legacy service. Closing its connections requeues any delivery it had not acknowledged.
- **Not covered:** a legacy retry message that expires during the move passes through RabbitMQ's at-most-once dead-lettering into `service.messages`. That is a property of the legacy queue, not of this procedure. The repeat-until-empty loop handles the timing, but a broker crash at that instant can still lose the message, as it could under the legacy service.
- **The current Rust release has two gaps for this cutover:**
  - It has no mode that declares its topology without starting the outbox dispatcher. Step 2 of the procedure needs a one-off call to `RabbitMqPublisher::connect`, as the harness makes.
  - Its default `serve` does not consume. Handling the migrated messages needs `serve_with_consumer` with the service's real handler.
- **Not run in CI,** like `interop/run.sh`. It needs a Rust toolchain or the pinned Rust tools image (`MIGRATION_CARGO`).
- **Evidence from 2026-12-18,** typescript-service-template `ab45514` and rust-service-template `3aaa61e`:
  - The run passed.
  - These sabotaged variants failed it: dropping headers on the move, skipping the dead-letter queue, skipping the retry-queue move, skipping the unacknowledged-delivery check, skipping the envelope check, and skipping one pending topic's binding (the current Rust dispatcher then fails with "unroutable").
