# Rust / TypeScript messaging contract

How TypeScript and Rust services exchange events through RabbitMQ. Both templates implement it.

**Status:** approved and implemented in the TypeScript template, and exchanged with generated Rust services in both directions ([scope and acceptance](ACCEPTANCE.md)). Migration of populated legacy Rust state is verified by `interop/legacy-migration/run.sh` ([ADR-008](decisions/ADR-008-migrate-legacy-rust-state-to-the-owning-service.md)).

## The contract

### Topology

- One durable RabbitMQ topic exchange, `service.events`, per virtual host. An event's type is both its routing key and its AMQP `type` property.
- Each service has a durable primary queue named from its validated, unique identity, for example `service.inventory.messages`. It is bound to the event types that service explicitly consumes.
- Replicas of one service share its queue. Different services have separate queues, so each gets its own copy.

### Publishing

- A producer stores a globally unique message ID, the event type and the unchanged Protobuf wire bytes in its PostgreSQL outbox, in the same transaction as the domain change.
- AMQP messages are persistent, carry the `message_id` and `type` properties and the unchanged Protobuf bytes, and use publisher confirmations and mandatory routing.
- The event type and ID must be valid AMQP short strings (at most 255 UTF-8 bytes). Validate them at the boundary; never truncate them.
- Outbox dispatch publishes to `service.events` with the event type as routing key. A row is marked sent only after the broker confirms and routes it. A crash after the confirmation and before the commit can produce a duplicate. There is no exactly-once delivery and no global ordering.

### Consuming

- Successful handling claims the message ID in the inbox and runs the application's writes in one PostgreSQL transaction, then commits before acknowledging the message.
- A duplicate ID is acknowledged without repeating its domain effects.
- The handler and unit-of-work factory are supplied explicitly. Default startup does not invent domain behaviour.

### Retries and dead letters

- Each service declares one durable quorum retry queue and one durable dead-letter queue, named from its primary queue.
- A failed handler rolls back the inbox and domain transaction, republishes the message to that service's retry or dead-letter queue with the same ID, type and bytes, waits for confirmation and routing, and only then acknowledges the original. A confirmed republish followed by a lost acknowledgement can produce a duplicate.
- The quorum retry queue uses RabbitMQ's at-least-once dead-lettering and `reject-publish` overflow, so expired messages return to the service's primary queue without relying on the default at-most-once dead-lettering.
- Redrive likewise returns dead letters to that primary queue and resets their retry metadata.

### Headers and compatibility

- The retry count stays in the AMQP header `x-service-retry-count`, in an integer representation both runtimes accept. Reject or quarantine malformed or out-of-range values rather than silently changing the message's identity.
- Retries and redrives preserve other application headers.
- Buf's `WIRE_JSON` rules compare Protobuf with the trusted base revision; removed field names and numbers are reserved.
- Rust and TypeScript tests exchange real broker messages in both directions, including binary bytes that are not valid UTF-8.

## Operational constraints and tradeoffs

- **The broker is not an event log.** A service that has not created and bound a durable queue does not receive earlier events. Mandatory publishing detects that _no_ queue matched, not that one expected subscriber is missing while another is bound. Deployments must create every required binding before producers emit; replay needs a separate mechanism.
- **Queue arguments are fixed once declared.** Declaring a queue again with incompatible arguments fails at the broker. Identities must be unique per bounded context and stable across replicas and restarts; renaming a service needs an explicit queue migration.
- **The retry-queue policy is a deployment prerequisite.** Broker operations must configure and verify `dead-letter-strategy=at-least-once`, `overflow=reject-publish`, a dead-letter exchange, and the `stream_queue` feature flag. RabbitMQ's default strategy is at-most-once. Publishing or consuming cannot set the policy up by themselves.
- **Each runtime checks it is talking to the right broker.** It gives its AMQP connection a random name and verifies that connection and virtual host through the management API before trusting the policy or the bindings. Management credentials need monitoring access, and errors must not expose them. This catches a misconfigured endpoint, not a malicious broker.
- **Legacy state is resolved explicitly.** Operators quiesce legacy producers and consumers and resolve the legacy primary, retry, dead-letter and pending-outbox state before retiring the old topology. Existing outbox topics can route to the new exchange only once their intended subscriber bindings are identified. Never silently discard or reinterpret messages. The procedure is in [Migrating a legacy Rust service](#migrating-a-legacy-rust-service).
- **Duplicates happen.** Publishing can duplicate deliveries around crashes or retry acknowledgements, so consumers must stay idempotent. Infrastructure failures stay visible and do not advance the outbox.

## Migrating a legacy Rust service

The steps are implemented and tested in `interop/legacy-migration/` ([ADR-008](decisions/ADR-008-migrate-legacy-rust-state-to-the-owning-service.md)). They apply when exactly one legacy service used the virtual host. The legacy queues record no owner, so shared queues need their ownership resolved by hand.

1. **Stop the legacy service.** The migration refuses while a legacy queue has a consumer or unacknowledged deliveries.
   - The legacy consumer used `basic.get`, which only management statistics show.
   - So the migration first verifies that the management API serves the same broker and virtual host, and refuses when the statistics are missing.
   - Even then, the check can lag by up to one statistics interval.
2. **Declare the new topology.** Declare each subscriber's queue and bindings on `service.events`, and the migrating service's own topology. Do not start the current Rust release yet: it starts its outbox dispatcher as soon as it runs and has no declare-only mode. Call `RabbitMqPublisher::connect` once, as the harness does.
3. **Check the pending outbox** with `checkLegacyOutbox`. It refuses rows that break the current envelope rules, and topics that match no binding. Pending rows, whose publication was never committed as sent, become new-topology events: they reach the services bound to their topic, not the legacy consumers.
4. **Move the queues** with `migrateLegacyQueues` (`soleLegacyService: true`):
   - Primary and retry messages go to `service.<identity>.messages`, and dead letters to `service.<identity>.messages.dead`.
   - Each copy keeps the ID, type, bytes, properties and `x-service-retry-count`. The broker's `x-death` records are dropped, and any other header stops the run.
   - Each legacy message is acknowledged only after its copy is confirmed and routed.
   - The run stops on a message the current services would misread, or one with another header (including `CC`/`BCC`), and leaves it in place.
   - The legacy queues are deleted only when empty and idle.
5. **Start the current Rust release.** Its dispatcher publishes the pending `outbox_messages` rows (the same table) to `service.events`. Migrated messages are handled only if the service runs `serve_with_consumer` with its real handler; the default `serve` does not consume.

Already-dispatched messages go to their owner rather than through the exchange, because republishing them by type would hand them to services that never received them under the legacy topology.

## The previous Rust topology

Before this contract, the Rust template published persistent messages through the RabbitMQ default exchange to the fixed `service.messages` queue.

- It stored `message_id`, `topic` and opaque bytes in the outbox. The AMQP `message_id` was the stored ID, and the AMQP `type` was the stored topic.
- A consumer claimed the ID in the PostgreSQL inbox in the same transaction as its handler, and committed before acknowledging.
- Failed deliveries were republished to fixed retry and dead-letter queues. The retry queue returned messages to the fixed primary queue after one second.
- A broker-confirmed publish came before marking an outbox row sent.
- Default startup did not attach a consumer.

That topology could not route events between services: independent consumers on the same virtual host and queue competed for messages, and an outbox row did not name a destination.
