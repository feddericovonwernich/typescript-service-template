# TypeScript service template

**Not ready for use:** the central TypeScript workflows and a verified tools image are not published yet. Track the release blocker in [the implementation plan](docs/IMPLEMENTATION-PLAN.md).

Private GitHub template for standalone TypeScript microservices, one repository per bounded context.

Use Node.js 26.13.0 and pnpm 12.27.0 to generate a service:

```sh
node generate.mjs orders-api github-owner ../orders-api
cd ../orders-api
pnpm install --frozen-lockfile --ignore-scripts
git config core.hooksPath .githooks
```

The arguments are the service name, GitHub owner and a destination whose parent exists. The generator validates names and refuses an existing destination. It writes a standalone pnpm package and lockfile; see its `README.md` and `docs/DESIGN.md` for runtime configuration and RabbitMQ prerequisites.

Generated repositories call [service-workflows](https://github.com/feddericovonwernich/service-workflows) for their PR and local quality gate, manual mutation workflow, and image publishing. Set repository protection to require the central quality check and pull requests before merging.

Run `node --test generate.test.mjs` to verify generation. Template PRs generate a fresh fixture and run the central gate.
