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
- **Pending outbox rows** are rows whose publication was never committed as sent. Usually that means they were never published. But a legacy crash between publishing and committing can leave a row that is both queued and pending. The current Rust template keeps the same `outbox_messages` table (its migration file is unchanged since `6d0a315`), so it publishes them to `service.events` by topic as soon as it starts.

## Options
- **Queued messages:**
  - *Republish to `service.events` by type.* That would hand already-dispatched messages to every service now bound to the type, which reinterprets them.
  - *Move them unchanged to one service's new queues.* The legacy queues record no owner, so this is only correct when exactly one legacy service used the virtual host. That is the case for a generated service with its own broker or virtual host.
- **Pending rows:**
  - *Deliver them to the old owner, as legacy dispatch would have.* This keeps legacy semantics, but needs a dispatcher the current release does not have.
  - *Let them become new-topology events.* The contract already allows this once subscriber bindings are identified.

## Decision
- **Queued messages** move to the confirmed owner's queues: primary and retry messages to `service.<identity>.messages`, dead letters to `service.<identity>.messages.dead`. The caller must confirm with `soleLegacyService: true` that exactly one legacy service used the virtual host. Otherwise ownership is resolved by hand.
- **Pending rows become new-topology events**, published by the current Rust dispatcher to the services bound to their topic. A pending row's audience therefore changes from the legacy consumers to the current subscribers. That is intended. For a row that is also queued, the owner gets the moved copy, plus a second copy if it is bound to that topic, and its inbox applies the message once. Subscribers get it once, from the row.
- **The procedure is code** in `interop/legacy-migration/migrate.mjs`:
  - `checkLegacyOutbox` refuses pending rows that break the current envelope rules (ID and type at most 255 bytes, no NUL, no `*` or `#` in the type), or whose topic matches no binding.
  - `migrateLegacyQueues` refuses while a target queue is missing, or while a legacy queue has a consumer or unacknowledged deliveries. The legacy consumer used `basic.get`, which only the management statistics show. So the run first checks that the management API serves the AMQP connection's broker and virtual host (`verifyBroker`, the template's `verifyBrokerIdentity`). It then waits one statistics interval (5 s by default), and refuses if a queue's statistics are missing.
  - It stops on a primary or retry message that breaks the envelope rules, and on any message with a header other than an integer `x-service-retry-count`. That includes `CC`/`BCC`, which the broker would act on. The message is left in place, and the error lists what the run had already moved.
  - It acknowledges each legacy message only after the broker confirms and routes the copy.
  - It retires the legacy queues only when empty and idle, retry first.
- **The test** is `interop/legacy-migration/run.sh`:
  - It produces the legacy state with the real legacy code (`6d0a315`).
  - It also adds a row that is both queued and pending, a message still waiting in the retry queue, and one message per refusal.
  - It then runs the current Rust template's dispatcher and consumer, plus TypeScript subscribers.
  - It checks what arrived in each queue and which effects were applied.

## Consequences
- **What a copy preserves:** the message ID, type, bytes, AMQP properties and retry count. The retry count is re-encoded by amqplib as a possibly narrower integer type (the legacy `LongUInt` arrives as a smaller type, which the current Rust and TypeScript consumers accept). The broker's `x-death` records from the legacy retry queue are dropped. Legacy services set no other header, so any other header stops the run rather than risk a lossy re-encoding. One limit remains: amqplib decodes every numeric wire type to a JavaScript number. A retry count sent as an integral float would therefore pass and be republished as an integer, where the legacy consumer would have read it as zero. Legacy services only ever wrote it as `LongUInt`.
- **Duplicates:** a crash between a confirmed copy and the legacy acknowledgement duplicates that message. Consumers deduplicate by ID, and running the migration again continues where it stopped.
- **The quiescence check is a backstop.** Statistics can be stale within one interval, so the real precondition is a stopped legacy service. Closing its connections requeues any delivery it had not acknowledged.
- **Not covered:** a legacy retry message that expires during the move passes through RabbitMQ's at-most-once dead-lettering into `service.messages`. That is a property of the legacy queue, not of this procedure. The repeat-until-empty loop handles the timing, but a broker crash at that instant can still lose the message, as it could under the legacy service.
- **The current Rust release has two gaps for this cutover:**
  - It has no mode that declares its topology without starting the outbox dispatcher. Step 2 of the procedure needs a one-off call to `RabbitMqPublisher::connect`, as the harness makes.
  - Its default `serve` does not consume. Handling the migrated messages needs `serve_with_consumer` with the service's real handler.
- **Not run in CI,** like `interop/run.sh`. It needs a Rust toolchain or the pinned Rust tools image (`MIGRATION_CARGO`).
- **Evidence from 2026-12-18:** the code in typescript-service-template PR #30, run against rust-service-template `3aaa61e` (current) and `6d0a315` (legacy).
  - The run passed.
  - These sabotaged variants failed it: dropping headers on the move, skipping the dead-letter queue, skipping the retry-queue move, skipping the unacknowledged-delivery check, skipping the envelope check, and skipping one pending topic's binding (the current Rust dispatcher then fails with "unroutable").
  - The run that adds a message to the retry queue depends on timing. It has to move the message within the legacy one-second TTL. On a slow machine it fails rather than passing wrongly.
