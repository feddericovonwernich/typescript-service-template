# TypeScript service

This service is one bounded context. See [the service design](docs/DESIGN.md) for messaging guarantees, RabbitMQ policy prerequisites, and queue isolation.

Use Node.js 26.13.0 and pnpm 12.27.0. Install with `pnpm install --frozen-lockfile --ignore-scripts`, then run `pnpm run typecheck`, `pnpm run build`, and `pnpm test`. PostgreSQL and RabbitMQ integration tests require Docker.

Configure `SERVICE_DATABASE_URL`, `SERVICE_RABBITMQ_URL`, `SERVICE_RABBITMQ_MANAGEMENT_URL`, and `SERVICE_OTLP_ENDPOINT` before `pnpm start`. `SERVICE_IDENTITY` defaults to the generated service name; `SERVICE_EVENT_BINDINGS` selects subscribed event patterns. `SERVICE_HOST` and `SERVICE_PORT` default to `0.0.0.0` and `8080`.

`GET /health/live` reports process liveness; `GET /health/ready` checks PostgreSQL and RabbitMQ. Startup runs migrations and dispatches the transactional outbox. Message consumption requires a real application handler supplied to the composition root.

Run `python3 guards/run.py` (Python 3.9+) for the repository guards, their checks and the tests; [the guard history](guards/HISTORY.md) explains each rule. Enable the shared local gate with `git config core.hooksPath .githooks`. PRs run the guards and the same central checks, and pushes to `main` run the guards again; mutation testing is available through the manual GitHub Actions workflow. Main pushes and selected-branch dispatches build and publish GHCR images.

Before distributing an image or other artifact, review `target/quality/licenses.json`, retain required attribution and license notices, and comply with any MPL-2.0 obligations for covered files.
