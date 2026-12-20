# TypeScript service

This service owns one business area (a _bounded context_). It serves HTTP, stores its data in PostgreSQL, and exchanges Protobuf events with other services through RabbitMQ. [The service design](docs/DESIGN.md) explains how messaging works and what RabbitMQ must be set up with.

## Quickstart

You need Node.js 26.13.0, pnpm 12.27.0, Python 3.9+ and Docker (the container tests start PostgreSQL and RabbitMQ).

```sh
pnpm install --frozen-lockfile --ignore-scripts
git config core.hooksPath .githooks   # run the quality gate before each commit
pnpm run typecheck
pnpm test                             # unit tests and container tests
python3 guards/run.py                 # guards, their own checks, then the tests
```

To run the service, build it, set the configuration below, and start it:

```sh
pnpm run build
pnpm start
```

## Configuration

| Variable                          | Required | Meaning                                                                                                                                            |
| --------------------------------- | -------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SERVICE_DATABASE_URL`            | yes      | PostgreSQL URL (`postgres://` or `postgresql://`).                                                                                                 |
| `SERVICE_RABBITMQ_URL`            | yes      | RabbitMQ URL (`amqp://` or `amqps://`). Its path is the virtual host.                                                                              |
| `SERVICE_RABBITMQ_MANAGEMENT_URL` | yes      | RabbitMQ management API for the same broker and virtual host. The service uses it to check its queues, bindings and retry policy before consuming. |
| `SERVICE_OTLP_ENDPOINT`           | yes      | OpenTelemetry collector (`http://` or `https://`).                                                                                                 |
| `SERVICE_IDENTITY`                | no       | Names this service's queues. Defaults to the package name.                                                                                         |
| `SERVICE_EVENT_BINDINGS`          | no       | Comma-separated event patterns this service subscribes to.                                                                                         |
| `SERVICE_HOST`, `SERVICE_PORT`    | no       | Listen address. Default `0.0.0.0` and `8080`.                                                                                                      |

The URLs may contain credentials. The service never logs them; never commit them.

On startup the service runs its migrations and starts sending events from its outbox. It only consumes events once you pass a real handler to `runService` in `src/startup.ts`.

- `GET /health/live`: the process is running.
- `GET /health/ready`: PostgreSQL and RabbitMQ are reachable.

## Where things live

| Path                                              | What                                                                                                         |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `src/domain/`, `src/application/`                 | Business rules, and the ports (interfaces) they need. They never import infrastructure.                      |
| `src/adapters/inbound/`, `src/adapters/outbound/` | HTTP, PostgreSQL and RabbitMQ implementations of those ports.                                                |
| `src/startup.ts`                                  | Wires the adapters together.                                                                                 |
| `migrations/`                                     | SQL migrations.                                                                                              |
| `proto/`                                          | Protobuf event contracts.                                                                                    |
| `test/unit/`                                      | Fast tests with fakes, no containers.                                                                        |
| `test/`                                           | Container tests against real PostgreSQL and RabbitMQ.                                                        |
| `test/contracts/`                                 | What the fakes assume about PostgreSQL and RabbitMQ. The container tests check it against the real services. |
| `guards/`                                         | Repository guards. [The guard history](guards/HISTORY.md) explains each rule.                                |

## Checks

| Check                                  | What it does                                                                                                                                                                                                                                                                      | Runs on                                           |
| -------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------- |
| `central-quality / typescript-quality` | The shared [quality gate](https://github.com/feddericovonwernich/service-workflows/blob/main/docs/QUALITY-POLICY.md): build, lint, tests, coverage, architecture rules, Protobuf and OpenAPI compatibility, licenses and vulnerabilities. The pre-commit hook runs the same gate. | PRs                                               |
| `guards`                               | `python3 guards/run.py`, compared with the PR base.                                                                                                                                                                                                                               | PRs and pushes to `main`                          |
| `contract-mutation`                    | Changes each value in `test/contracts/`, and needs a container test to fail for every change (`pnpm run test:contract-mutation`).                                                                                                                                                 | PRs and pushes to `main`                          |
| `mutation` workflow                    | Mutation testing of the production code against `test/unit/`. Slow, so it is never a PR check.                                                                                                                                                                                    | Started by hand                                   |
| `publish image` workflow               | Runs the quality gate, then builds, scans and publishes the image to GHCR.                                                                                                                                                                                                        | Pushes to `main`, or started by hand for a branch |

Protect `main` by requiring pull requests and the first three checks.

## Licenses

Before distributing the image or another artifact, review `target/quality/licenses.json`. Keep the required attribution and license notices, and meet any MPL-2.0 obligations for covered files.
