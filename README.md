# TypeScript service template

**Status:** generation checks, the central quality gate and the guards run on every pull request; the generation checks and guards run again on pushes to `main`. Image publication from `main` last succeeded on 2026-12-18 ([run 50386814372](https://github.com/feddericovonwernich/typescript-service-template/actions/runs/50386814372)). What is verified, and how, is in [scope and acceptance](docs/ACCEPTANCE.md); open work is in [issues](https://github.com/feddericovonwernich/typescript-service-template/issues).

Public GitHub template for standalone TypeScript microservices, one repository per bounded context.

Use the Node.js version in `template/.nvmrc` and the pnpm version in `packageManager` of `template/package.json` to generate a service:

```sh
node generate.mjs orders-api github-owner ../orders-api
cd ../orders-api
git init
pnpm install --frozen-lockfile --ignore-scripts
git config core.hooksPath .githooks
```

The arguments are the service name, GitHub owner and a destination whose parent exists. The generator validates names and refuses an existing destination. It customizes the package name and author and writes a standalone pnpm package and lockfile; see its `README.md` and `docs/DESIGN.md` for runtime configuration and RabbitMQ prerequisites.

Generated repositories call [service-workflows](https://github.com/feddericovonwernich/service-workflows) for their PR and local quality gate, manual mutation workflow, and image publishing. Set repository protection to require pull requests and both the `guards` and central quality checks before merging.

Template PRs run the `generator` and `guards` jobs, and the central quality gate against a service freshly generated from the PR's commit (install, build, tests, coverage, contracts and security; [ADR-005](docs/decisions/ADR-005-gate-a-generated-service-on-pull-requests.md)); an `arm64-image` job builds the image on an ARM64 runner and checks it reaches readiness ([ADR-006](docs/decisions/ADR-006-verify-arm64-in-ci.md)); pushes to `main` run `generator`, `guards` and `arm64-image` again. Pushes to `main` and manual workflow dispatches build and publish that application as the template image without generating a service. Run `node --test generate.test.mjs` to verify generation.

Generated services ship deterministic guards (`python3 guards/run.py`, Python 3.9+): file size, layout, documentation links, hexagonal/DDD architecture boundaries through dependency-cruiser, pinned runtime versions, and the guards' own history. See `template/guards/HISTORY.md`.
