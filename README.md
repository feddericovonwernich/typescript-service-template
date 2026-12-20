# TypeScript service template

A GitHub template for TypeScript microservices. Each generated service is its own repository and owns one business area (a _bounded context_). It talks to other services through RabbitMQ events and can interoperate with services generated from the Rust template.

## What a generated service gets

- **An HTTP API** on Fastify, with liveness and readiness endpoints and an OpenAPI description generated from its route schemas.
- **PostgreSQL** with migrations, and **RabbitMQ** events in Protobuf. Events are delivered at least once, through a transactional inbox and outbox, with retries and a dead-letter queue.
- **OpenTelemetry** traces and metrics.
- **A layered structure** (domain, application, adapters) that a check enforces, so business code never depends on infrastructure.
- **Tests:** fast unit tests with fakes, and container tests against real PostgreSQL and RabbitMQ (Testcontainers).
- **Guards:** a Python script, `guards/run.py`, that refuses known mistakes, such as misplaced files, oversized files, broken doc links and disagreeing version pins. [The guard history](template/guards/HISTORY.md) explains each rule.
- **CI and publishing** through the shared [service-workflows](https://github.com/feddericovonwernich/service-workflows) repository: the quality gate, mutation testing and a scanned container image on GHCR.

## Generate a service

You need Node.js (the version in `template/.nvmrc`), pnpm (the version in `packageManager` in `template/package.json`), Python 3.9+ and Docker.

```sh
node generate.mjs orders-api github-owner ../orders-api   # service name, GitHub owner, destination
cd ../orders-api
git init
pnpm install --frozen-lockfile --ignore-scripts
git config core.hooksPath .githooks                       # run the quality gate before each commit
```

The generator checks the names, refuses a destination that already exists, and sets the package name and author. Then read the new service's `README.md`.

On GitHub, protect `main`: require pull requests and the checks a generated service runs (see below).

## Checks

| Check                                  | What it does                                                                                                                                                        | Runs on                                           |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------- |
| `central-quality / typescript-quality` | The shared quality gate from service-workflows: build, lint, tests, coverage, architecture rules, Protobuf and OpenAPI compatibility, licenses and vulnerabilities. | PRs                                               |
| `guards`                               | The repository guards.                                                                                                                                              | PRs and pushes to `main`                          |
| `contract-mutation`                    | Changes each value the fakes assume about PostgreSQL and RabbitMQ (`test/contracts/`), and needs a container test to fail for every change.                         | PRs and pushes to `main`                          |
| `mutation` workflow                    | Mutation testing of the production code against the fast unit tests. Slow, so it is never a PR check.                                                               | Started by hand                                   |
| `publish image` workflow               | Runs the quality gate, then builds, scans and publishes the image.                                                                                                  | Pushes to `main`, or started by hand for a branch |

A generated service should require the first three. This template repository requires the same three, plus:

- `generator`: `generate.test.mjs` generates two services and checks them. It also checks that the architecture rules match the central copy.
- `arm64-image`: builds the image on ARM64 and checks that it reaches readiness ([ADR-006](docs/decisions/ADR-006-verify-arm64-in-ci.md)).

Here the quality gate runs on a service freshly generated from the PR ([ADR-005](docs/decisions/ADR-005-gate-a-generated-service-on-pull-requests.md)). Run `node --test generate.test.mjs` to check generation locally.

## More

- [Scope and acceptance](docs/ACCEPTANCE.md): what the template must do, and the evidence that it does.
- [The messaging contract](docs/MESSAGING-CONTRACT.md) shared with Rust services.
- [Decision records](docs/decisions/README.md).
- [Open issues](https://github.com/feddericovonwernich/typescript-service-template/issues).
- [AGENTS.md](AGENTS.md), for coding agents.
