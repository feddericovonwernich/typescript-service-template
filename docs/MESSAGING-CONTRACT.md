# Rust / TypeScript messaging contract

Status: approved and implemented in the TypeScript template; exchanged with generated Rust services in both directions (see [scope and acceptance](ACCEPTANCE.md)). Migration of populated legacy Rust state is verified by `interop/legacy-migration/run.sh` ([ADR-008](decisions/ADR-008-migrate-legacy-rust-state-to-the-owning-service.md)).

## Previous Rust topology

Before this change, the Rust template published persistent messages through the RabbitMQ default exchange to the fixed `service.messages` queue. It stored `message_id`, `topic`, and opaque bytes in the outbox; the AMQP `message_id` was the stored ID, and AMQP `type` was the stored topic. A consumer claimed the ID in the PostgreSQL inbox in the same transaction as its handler, committed before acknowledging, and republished failed deliveries to fixed retry/dead-letter queues. The retry queue returned to the fixed primary queue after one second. A broker-confirmed publish preceded marking an outbox row sent. Default startup did not attach a consumer.

That topology did not provide cross-service event routing: independent consumers using the same virtual host and queue competed for copies, and an outbox row did not identify a particular destination.

## Shared contract

- One durable RabbitMQ topic exchange, `service.events`, per virtual host; event type is the routing key and the AMQP `type` property. A durable primary queue is named from each service's validated unique identity, for example `service.inventory.messages`. The queue is bound for the event types that service explicitly consumes. Separate replicas of one service share its queue; different services have separate queues and get their own copies.
- Producers persist a globally unique message ID, event type and unchanged Protobuf wire bytes in their PostgreSQL outbox, in the same transaction as domain changes. AMQP messages are persistent, use `message_id` and `type` properties, carry the Protobuf bytes unchanged, and require publisher confirmations and mandatory routing. Event type and ID must be valid AMQP short strings (at most 255 UTF-8 bytes); validate these at the boundary instead of truncating.
- Outbox dispatch publishes to `service.events` using the event type as routing key. Mark an outbox row sent only after confirmation and successful routing; crash after confirmation before commit can produce duplicates. No exactly-once or global ordering guarantee.
- A service declares one durable quorum retry queue and one durable dead-letter queue derived from its own primary queue. Failed handling rolls back the inbox/domain transaction, republishes to that service's retry or dead-letter queue with the same ID, type and bytes, waits for confirmation and routing, and only then acknowledges the original. The quorum retry queue uses RabbitMQ's at-least-once dead-lettering and `reject-publish` overflow so expiry transfers return to that service's primary queue without relying on default at-most-once dead-lettering. Redrive likewise returns to that primary queue and resets retry metadata. A confirmed republish followed by a lost acknowledgement can produce duplicates.
- Successful handling claims the message ID and executes application writes in one PostgreSQL transaction, then commits before broker acknowledgement. Duplicate IDs are acknowledged without repeating domain effects. A handler and unit-of-work factory are supplied explicitly; default bootstrap does not fabricate domain behavior.
- Retry count remains the AMQP header `x-service-retry-count`; use an integer representation accepted by both runtimes and reject or quarantine malformed/out-of-range values rather than silently changing the message identity. Preserve other application headers during retries and redrives.
- Buf `WIRE_JSON` compatibility rules compare Protobuf against the trusted base revision; removed field names/numbers are reserved. Rust and TypeScript tests exchange actual broker messages both directions, including binary bytes that are not valid UTF-8.

## Migrating a legacy Rust service

The steps are implemented and tested in `interop/legacy-migration/` ([ADR-008](decisions/ADR-008-migrate-legacy-rust-state-to-the-owning-service.md)):

1. Stop every legacy producer and consumer of `service.messages`. The migration refuses while a legacy queue has a consumer.
2. Declare each subscriber's queue and bindings on `service.events`, and the migrating service's own topology. The current Rust release starts its outbox dispatcher as soon as it runs, so do not start it yet. Declare its topology the way the harness does, through `RabbitMqPublisher::connect`, which declares the queues and bindings without dispatching.
3. Check the pending outbox: `checkLegacyOutbox` refuses while a pending topic matches no binding. Add the missing subscriber, or resolve those rows by hand.
4. Move the queues with `migrateLegacyQueues`:
   - Primary and retry messages go unchanged (ID, type, headers including `x-service-retry-count`, bytes) to `service.<identity>.messages`.
   - Dead letters go to `service.<identity>.messages.dead`.
   - Each message is acknowledged only after its copy is confirmed and routed.
   - The legacy queues are then deleted, but only when empty and idle.
5. Start the current Rust release. Its dispatcher publishes the pending `outbox_messages` rows (same table) to `service.events`, and its consumer handles the migrated messages.

Already-dispatched messages go to their owning service rather than through the exchange, because republishing by type would give copies to services that never subscribed to them under the legacy topology.

## Operational constraints and tradeoffs

- The broker is not an event log: services that have not created and bound a durable queue do not receive earlier events. Mandatory publication detects zero matching queues, not a missing expected subscriber when another queue is bound. Deployment must establish all required bindings before producers emit; replay requires a separate mechanism.
- Queue declaration changes with incompatible arguments fail at the broker. Identities must be unique per bounded context and stable across replicas and restarts; a renamed service requires an explicit queue migration.
- Broker operations must configure and verify the retry-queue policy: `dead-letter-strategy=at-least-once`, `overflow=reject-publish`, a dead-letter exchange, and the `stream_queue` feature flag. The default strategy is at-most-once. Policy provisioning and verification are deployment prerequisites; publishing or consuming alone cannot establish them.
- Each runtime assigns a random AMQP connection name and verifies that connection and virtual host through the management API before trusting policy or bindings. Management credentials require monitoring access; errors must not expose them. This detects endpoint misconfiguration, not a malicious broker.
- Operators must quiesce legacy producers/consumers and explicitly resolve legacy primary, retry, dead-letter, and pending-outbox state before retiring old topology. Existing outbox topics can route to the new exchange only after their intended subscriber bindings are identified. Do not silently discard or reinterpret messages. The procedure is below.
- Publishing may create duplicate deliveries around crashes or retry acknowledgements; consumers must remain idempotent. Infrastructure failures remain visible and do not advance outbox state.
