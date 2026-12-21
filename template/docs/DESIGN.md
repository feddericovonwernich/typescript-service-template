# Service design

How this service is built, how its messaging works, and how to run and test it. For the commands and environment variables, start with [the README](../README.md). To add your first endpoint or event handler, follow [Adding a feature](ADDING-A-FEATURE.md).

## Glossary

- **Bounded context:** one business area with its own model and data. This service owns one; other services own theirs, and they talk only through events and APIs.
- **Hexagonal layers (ports and adapters):** business code sits in the middle and declares _ports_, interfaces for what it needs (save an order, publish an event). _Adapters_ implement those ports with real technology (PostgreSQL, RabbitMQ, HTTP). Business code never imports an adapter.
- **Domain:** the business rules (`src/domain/`).
- **Application:** the use cases that run those rules and the ports they need (`src/application/`).
- **Inbound adapter:** something that calls into the service, such as an HTTP route or the RabbitMQ consumer.
- **Outbound adapter:** something the service calls, such as PostgreSQL or the RabbitMQ publisher.
- **Composition root:** the one place that creates the adapters and connects them to the use cases (`src/startup.ts` and `src/main.ts`).
- **Unit of work:** what a use case can do inside one database transaction. Everything in it commits together or not at all.
- **Outbox:** a table where the service writes events to publish, in the same transaction as the data change that caused them. A background dispatcher publishes them afterwards: an event is published only if its change committed, and at least once (sometimes twice).
- **Inbox:** a table of message IDs already handled, so a message delivered twice changes data only once.
- **At-least-once delivery:** every message arrives, but some may arrive more than once. Handlers must tolerate that (the inbox does most of the work).
- **Retry queue and dead-letter queue:** where a message goes when its handler fails. The retry queue sends it back after a delay; after too many failures it goes to the dead-letter queue and stays there.
- **Redrive:** moving dead-lettered messages back to the main queue, after fixing what made them fail.
- **Binding:** a rule in RabbitMQ that sends events of a given type to a queue. A service subscribes to an event type by binding its queue to it.
- **Contract:** a published interface other services rely on: the Protobuf events in `proto/` and the HTTP API's OpenAPI description. A _breaking_ change to one fails the quality gate.
- **Trusted base revision:** the commit a pull request is compared against (its base branch), so a contract or guard can only change in ways the base allows.
- **Central quality gate:** the shared checks in [service-workflows](https://github.com/fvw-development-center/service-workflows) (build, lint, tests, coverage, architecture rules, contracts, licenses, vulnerabilities). CI and the pre-commit hook run the same gate, in a pinned Docker image.
- **Guards:** this repository's own checks (`python3 guards/run.py`) for mistakes a program can refuse, such as a file in the wrong place. [The guard history](../guards/HISTORY.md) explains each one.
- **Container tests:** tests directly in `test/` that start real PostgreSQL and RabbitMQ in Docker (Testcontainers).
- **Fakes:** in-memory stand-ins for PostgreSQL or RabbitMQ that the fast tests in `test/unit/` use.
- **Fake contracts:** what the fakes assume about the real services (SQL, management API answers), kept in `test/contracts/` and checked against the real services by container tests.
- **Contract mutation:** the `contract-mutation` check changes each value in `test/contracts/` and requires a container test to fail for every change, so a fake contract that no container test really checks is caught.
- **Mutation testing:** a tool changes the code on purpose (a `>` becomes `>=`, a string becomes empty) and checks that some test fails. A change no test notices is a gap in the tests.

## Layers

```mermaid
flowchart LR
  subgraph inbound["Inbound adapters"]
    http["HTTP routes<br/>src/app.ts, src/adapters/inbound/"]
    consumer["RabbitMQ consumer<br/>src/adapters/inbound/messaging/"]
  end
  subgraph core["Business code"]
    application["Application: use cases and ports<br/>src/application/"]
    domain["Domain: business rules<br/>src/domain/"]
  end
  subgraph outbound["Outbound adapters"]
    postgres["PostgreSQL and the outbox<br/>src/adapters/outbound/postgres/"]
    publisher["RabbitMQ publisher<br/>src/adapters/outbound/rabbitmq/"]
  end
  http --> application
  consumer --> application
  application --> domain
  postgres -. implements ports of .-> application
  publisher -. implements ports of .-> application
```

Arrows point the way code may depend. Domain and application code never import HTTP, PostgreSQL, RabbitMQ or telemetry code, and inbound adapters never import outbound ones. The `architecture-boundaries` guard and the quality gate refuse a change that breaks this. `src/startup.ts` composes everything: it runs the migrations, checks the broker, serves HTTP, starts the outbox dispatcher and, when given a handler, the consumer.

## Messaging

```mermaid
flowchart LR
  write["Use case: data change<br/>+ outbox row, one transaction"] --> dispatcher["Outbox dispatcher"]
  dispatcher -->|"publish, type = routing key"| exchange{{"service.events<br/>topic exchange"}}
  exchange -->|"binding per event type"| primary["service.IDENTITY.messages"]
  primary -->|"malformed"| dead
  primary --> handler["Consumer: inbox claim<br/>+ handler, one transaction"]
  handler -->|"fails, up to 3 times"| retry["…messages.retry<br/>(1 s delay)"]
  retry --> primary
  handler -->|"fails again"| dead["…messages.dead"]
  dead -->|"--redrive-dead-letters"| primary
```

**Messages.** Each message carries Protobuf bytes, an AMQP `message_id`, and an AMQP `type` that is also its routing key on the `service.events` topic exchange. Each service has its own durable primary, retry and dead-letter queues, named from `SERVICE_IDENTITY`. Replicas of one service share its queue; different services get their own copies.

**Publishing.** A use case writes its data and an outbox row in one PostgreSQL transaction. The dispatcher publishes pending rows and marks a row sent only after RabbitMQ confirms it. A crash between the two can send an event twice, never zero times.

**Consuming.** The consumer claims the message ID in the inbox and runs the handler in one transaction, commits, and only then acknowledges the message. A duplicate is acknowledged without running the handler again. A failed handler rolls back; the message goes to the retry queue and comes back after one second, up to three times, then to the dead-letter queue. A malformed message (an invalid ID, type or retry count) goes straight to the dead-letter queue. A failure outside the handler, such as a lost database connection, stops the consumer and the service instead of retrying. Delivery is at least once, so handlers must be idempotent.

**Broker setup.** Before the service starts, RabbitMQ must have a policy on the service's quorum retry queue with `dead-letter-strategy=at-least-once`, `overflow=reject-publish` and an empty `dead-letter-exchange`, and the `stream_queue` feature flag must be enabled. On startup the service checks these through the management API, and refuses to start without them rather than fall back to RabbitMQ's default at-most-once dead-lettering, which can lose messages. [Run it locally](#run-it-locally) shows the commands. The management endpoint must address the same RabbitMQ cluster and virtual host as AMQP, with permission to read cluster and queue metadata.

**Subscriptions.** `SERVICE_EVENT_BINDINGS` lists the event types (topic patterns) this service's queue is bound to. RabbitMQ is not an event log: a service that was not bound when an event was published never receives it.

**Every published event type needs a subscriber.** Publishing is _mandatory_: if no queue at all is bound to an event's type, RabbitMQ returns it. The event stays in the outbox, and the service logs `Outbox event <id> is waiting: … no queue is bound to routing key "<type>" …`, counts it in `outbox.publish.unroutable`, and retries after 1 s, doubling up to 30 s. It keeps serving and consuming, and sends the event once a queue is bound. Events behind it usually wait too, though with several replicas another one can send them first ([ADR-012](https://github.com/fvw-development-center/typescript-service-template/blob/main/docs/decisions/ADR-012-unroutable-events-wait-in-the-outbox.md)). So start (or bind) the subscribers of an event type before the producer emits it. Mandatory publishing only detects _no_ queue; it cannot tell that one particular subscriber is missing while another is bound.

**Changing subscriptions.** Stop the old replicas first, and change one service's topology at a time: the management check and the binding are not atomic. Remove stale `service.events` bindings of this service's queue explicitly before starting the new configuration; the service refuses to start with unexpected bindings rather than delete them itself.

**Redrive.** Run `node dist/main.js --redrive-dead-letters` with the same configuration to move dead-lettered messages back to the primary queue. Redrive and broker failures can duplicate messages; keep and inspect the originals.

## Run it locally

Start PostgreSQL and RabbitMQ in Docker, set RabbitMQ up, and start the service:

```sh
docker run -d --name local-postgres -e POSTGRES_PASSWORD=local -p 127.0.0.1:5432:5432 postgres:17.2-alpine
docker run -d --name local-rabbitmq -p 127.0.0.1:5672:5672 -p 127.0.0.1:15672:15672 rabbitmq:4.1.0-management-alpine
# wait for RabbitMQ to start (running rabbitmqctl earlier can crash it)
until curl -sf -u guest:guest http://127.0.0.1:15672/api/overview >/dev/null; do sleep 2; done

docker exec local-rabbitmq rabbitmqctl set_policy safe-retry '^service\..*\.messages\.retry$' \
  '{"dead-letter-strategy":"at-least-once","overflow":"reject-publish","dead-letter-exchange":""}' \
  --apply-to quorum_queues
docker exec local-rabbitmq rabbitmqctl enable_feature_flag stream_queue

export SERVICE_DATABASE_URL=postgres://postgres:local@127.0.0.1:5432/postgres
export SERVICE_RABBITMQ_URL=amqp://guest:guest@127.0.0.1:5672
export SERVICE_RABBITMQ_MANAGEMENT_URL=http://guest:guest@127.0.0.1:15672
export SERVICE_OTLP_ENDPOINT=http://127.0.0.1:4318
pnpm run build
pnpm start
```

In another terminal, `curl http://127.0.0.1:8080/health/ready` answers `{"status":"ok"}`. Without a collector at `SERVICE_OTLP_ENDPOINT` telemetry is simply not exported; the service still runs. Remove the containers with `docker rm -f local-postgres local-rabbitmq`.

## Contracts

The Protobuf events live in `proto/`; `pnpm run proto:generate` turns them into TypeScript in `src/contracts/generated/`. The OpenAPI description is generated from the HTTP routes' schemas. The gate builds it by calling `createApp` with only a readiness check, so `createApp` registers every route whether or not its use case is wired. Feature routes go in `featureRoutes` in `src/adapters/inbound/http/routes.ts` ([Adding a feature](ADDING-A-FEATURE.md#6-add-the-http-route-inbound-adapter) shows how), and `test/unit/routes-always-registered.test.ts` fails if wiring the use cases changes the routes. On every pull request the quality gate compares both with the base branch and fails on a breaking change. To make a breaking change, add a new version (`proto/<area>/v2/`) instead.

## Tests and checks

There are two kinds of tests:

- **Container tests**, directly in `test/`, start real PostgreSQL and RabbitMQ with Testcontainers. Use them for behaviour at the service's boundaries: HTTP in, data stored, events out. The quality gate requires them, on their own, to cover the adapters in `src/adapters/`, and requires each to fail when Docker is missing.
- **Unit tests**, in `test/unit/`, are fast and never start containers. They use fakes for PostgreSQL and RabbitMQ. Use them for business rules and edge cases.

The fakes take their SQL and RabbitMQ management answers from `test/contracts/`, and the container tests check those same values against the real services, so a fake cannot drift from reality unnoticed.

There are also two different mutation tests, and they answer different questions:

|                 | Production-code mutation                                         | Contract mutation                                               |
| --------------- | ---------------------------------------------------------------- | --------------------------------------------------------------- |
| Question        | Would the tests notice a bug in the code?                        | Would the container tests notice if a fake contract were wrong? |
| What it changes | The hand-written code in `src/` (not `src/contracts/generated/`) | The values in `test/contracts/`                                 |
| Tests it runs   | `test/unit/` only                                                | The container tests that import a contract                      |
| When            | The `mutation` workflow, started by hand (it is slow)            | The `contract-mutation` check, on every PR and push to `main`   |
| Passes when     | At least 80% of changes are caught                               | Every change is caught                                          |

Neither proves the tests are complete: Stryker makes a fixed set of changes, and it does not change plain numbers, for example.

```mermaid
flowchart LR
  pr["Pull request"] --> gate["central-quality / typescript-quality<br/>(required)"]
  pr --> guards["guards (required)"]
  pr --> contract["contract-mutation (required)"]
  push["Push to main"] --> guards
  push --> contract
  push --> publish["publish image:<br/>quality gate, build, scan, GHCR"]
  manual["Started by hand"] --> mutation["mutation"]
  manual --> publish
```

The [central quality policy](https://github.com/fvw-development-center/service-workflows/blob/main/docs/QUALITY-POLICY.md) defines the thresholds, how exceptions are approved, the evidence each run keeps, and what publishing requires.
