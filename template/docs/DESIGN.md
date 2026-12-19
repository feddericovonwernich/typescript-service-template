# Service design

This repository is one bounded context. Domain and application code are independent of HTTP, PostgreSQL, RabbitMQ and telemetry adapters. `src/startup.ts` composes the infrastructure; default startup serves HTTP and dispatches the transactional outbox. To consume events, pass a real application handler and transaction-scoped unit-of-work factory to `runService`.

## Configuration

Supply `SERVICE_DATABASE_URL`, `SERVICE_RABBITMQ_URL`, `SERVICE_RABBITMQ_MANAGEMENT_URL`, and `SERVICE_OTLP_ENDPOINT` at runtime. The management endpoint must address the same RabbitMQ cluster and virtual host as AMQP and have permission to inspect cluster and queue metadata. Optional `SERVICE_IDENTITY` defaults to the generated package name, and `SERVICE_EVENT_BINDINGS` is a comma-separated list of event routing patterns. `SERVICE_HOST` and `SERVICE_PORT` default to `0.0.0.0` and `8080`.

## Messaging

Messages carry Protobuf wire bytes, an AMQP `message_id`, and an AMQP `type` used as the `service.events` topic-exchange routing key. Each service has its own durable primary, retry and dead-letter queues; replicas of that service share its queue. Inbox claims and application changes share a PostgreSQL transaction. Outbox writes share a transaction with domain writes and are marked sent only after broker confirmation. Delivery is at least once; handlers must be idempotent.

Before the service starts, configure and verify a RabbitMQ policy on its quorum retry queue with `dead-letter-strategy=at-least-once`, `overflow=reject-publish`, and an empty default `dead-letter-exchange`; enable the `stream_queue` feature flag. The service checks the effective policy and does not silently fall back to at-most-once dead-lettering.

Declare required service bindings before publishing. RabbitMQ is not an event log: an unbound or newly added service cannot receive prior messages. Mandatory publishing detects no matching queues, not a particular missing subscriber. Subscription changes require stopping old replicas and serializing topology changes; the management check and binding are not atomic. Remove stale `service.events` queue bindings explicitly before starting the changed configuration. The service refuses unexpected stale bindings instead of deleting them automatically.

Run `node dist/main.js --redrive-dead-letters` with the same configuration to return dead-letter messages to that service's primary queue. Redrive and broker failures can produce duplicates; operators must preserve and inspect the original messages.

## Contracts and verification

Protobuf contracts live in `proto/`; OpenAPI is generated from HTTP schemas. The shared gate compares both against the trusted base revision. Use a new contract version for breaking changes.

Run the central local quality gate by enabling the hook with `git config core.hooksPath .githooks`. Tests in `test/` use Docker/Testcontainers; the fast tests in `test/unit/` use fakes, built from the contracts in `test/contracts/` that container tests check against the real services; on every PR, the `contract-mutation` job mutates those contracts against the container tests. The central gate requires the container tests alone to cover the adapters in `src/adapters/`. Mutation testing of the production code runs only `test/unit/`, against every production file, in a separate manual GitHub Actions workflow; it is not part of the PR or pre-commit gate. The [central quality policy](https://github.com/feddericovonwernich/service-workflows/blob/main/docs/QUALITY-POLICY.md) defines thresholds, exception handling, evidence, and publishing requirements.
