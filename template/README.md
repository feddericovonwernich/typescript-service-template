# TypeScript service

This service owns one business area (a _bounded context_). It serves HTTP, stores its data in PostgreSQL, and exchanges Protobuf events with other services through RabbitMQ. [The service design](docs/DESIGN.md) explains how messaging works and what RabbitMQ must be set up with. To add your first endpoint or event handler, follow [Adding a feature](docs/ADDING-A-FEATURE.md).

## Quickstart

You need Node.js 26.13.0, pnpm 12.27.0, Python 3.9+ and Docker (the container tests start PostgreSQL and RabbitMQ).

```sh
pnpm install --frozen-lockfile --ignore-scripts
git config core.hooksPath .githooks   # run the quality gate before each commit
pnpm run typecheck
pnpm test                             # unit tests and container tests
python3 guards/run.py                 # guards, their own checks, then the tests
```

## Run the service

First set up PostgreSQL and RabbitMQ. RabbitMQ needs the retry-queue policy and feature flag described in [the service design](docs/DESIGN.md#messaging). On startup the service checks them through the management API and exits if they are missing, even when it consumes nothing. Then set the configuration below and run:

```sh
pnpm run build
pnpm start
```

On startup the service runs its migrations, checks RabbitMQ, serves HTTP and starts sending events from its outbox.

- `GET /health/live`: the process is running.
- `GET /health/ready`: PostgreSQL answers and this service's RabbitMQ queue exists.

It only consumes events once `src/main.ts` passes a `ConsumerConfig` (your message handler and unit-of-work factory) as the third argument to `runService`. To return dead-lettered messages to the queue, see [the service design](docs/DESIGN.md#messaging).

## Configuration

| Variable                          | Required | Meaning                                                                                                                                                                         |
| --------------------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SERVICE_DATABASE_URL`            | yes      | PostgreSQL URL (`postgres://` or `postgresql://`).                                                                                                                              |
| `SERVICE_RABBITMQ_URL`            | yes      | RabbitMQ URL (`amqp://` or `amqps://`). Its path is the percent-encoded virtual host: for the default `/`, leave the path out or write `/%2F`. A bare trailing `/` is rejected. |
| `SERVICE_RABBITMQ_MANAGEMENT_URL` | yes      | Base URL (`http://` or `https://`) of the RabbitMQ management API for the same broker and virtual host, with credentials that can read its metadata.                            |
| `SERVICE_OTLP_ENDPOINT`           | yes      | Base URL (`http://` or `https://`) of an OTLP/HTTP collector, such as `http://collector:4318`. The service appends `v1/traces` and `v1/metrics`.                                |
| `SERVICE_IDENTITY`                | no       | Names this service's queues. Defaults to the package name.                                                                                                                      |
| `SERVICE_EVENT_BINDINGS`          | no       | Comma-separated event patterns this service subscribes to.                                                                                                                      |
| `SERVICE_HOST`, `SERVICE_PORT`    | no       | Listen address. Default `0.0.0.0` and `8080`.                                                                                                                                   |

The URLs may contain credentials. The service never logs them; never commit them.

## Where things live

| Path                       | What                                                                                                                                 |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `src/main.ts`              | Entry point: reads the configuration and calls `runService`, or redrives dead letters.                                               |
| `src/startup.ts`           | Wires the adapters together: migrations, broker checks, HTTP, outbox and consumer.                                                   |
| `src/app.ts`               | The HTTP app, its health routes, and registration of every feature route.                                                            |
| `src/config.ts`            | Reads and validates the environment variables.                                                                                       |
| `src/telemetry.ts`         | OpenTelemetry setup.                                                                                                                 |
| `src/domain/`              | Business rules. Not in the template; create it for your own. It never imports infrastructure.                                        |
| `src/application/`         | Use cases and the ports (interfaces) they need, such as the messaging ports. It never imports infrastructure.                        |
| `src/adapters/inbound/`    | The RabbitMQ consumer and the broker checks; feature HTTP routes in `http/routes.ts`.                                                |
| `src/adapters/outbound/`   | PostgreSQL, and RabbitMQ publishing and the outbox.                                                                                  |
| `src/contracts/generated/` | Code generated from `proto/` by `pnpm run proto:generate`. Not committed.                                                            |
| `migrations/`              | SQL migrations.                                                                                                                      |
| `proto/`                   | Protobuf event contracts.                                                                                                            |
| `test/unit/`               | Fast tests with fakes, no containers.                                                                                                |
| `test/`                    | Container tests against real PostgreSQL and RabbitMQ.                                                                                |
| `test/contracts/`          | What the fakes assume about PostgreSQL and RabbitMQ. The container tests check it against the real services.                         |
| `guards/`                  | Repository guards. [The guard history](guards/HISTORY.md) explains each rule.                                                        |
| `docs/`                    | [The service design](docs/DESIGN.md), [adding a feature](docs/ADDING-A-FEATURE.md) and [decision records](docs/decisions/README.md). |

## Checks

| Check                                  | What it does                                                                                                                                                                                                                                                                         | Runs on                                                  | Required |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------- | -------- |
| `central-quality / typescript-quality` | The shared [quality gate](https://github.com/fvw-development-center/service-workflows/blob/main/docs/QUALITY-POLICY.md): build, lint, tests, coverage, architecture rules, Protobuf and OpenAPI compatibility, licenses and vulnerabilities. The pre-commit hook runs the same gate. | PRs. On `main`, `publish image` runs it before building. | yes      |
| `guards`                               | `python3 guards/run.py --checks`: the guard rules and their own checks, not the tests. Compares with the PR base or, on pushes, with the previous branch tip when available.                                                                                                         | PRs and pushes to `main`                                 | yes      |
| `contract-mutation`                    | Changes each value in `test/contracts/`, and needs a container test to fail for every change (`pnpm run test:contract-mutation`).                                                                                                                                                    | PRs and pushes to `main`                                 | yes      |
| `mutation` workflow                    | Mutation testing of the production code against `test/unit/`. Slow, so it is never a PR check.                                                                                                                                                                                       | Started by hand                                          | no       |
| `publish image` workflow               | Runs the quality gate, then builds, scans and publishes the image to GHCR.                                                                                                                                                                                                           | Pushes to `main`, or started by hand for a branch        | no       |

Protect `main` by requiring pull requests and the checks marked required.

## Licenses

Before distributing the image or another artifact, review `target/quality/licenses.json`. Keep the required attribution and license notices, and meet any MPL-2.0 obligations for covered files.
