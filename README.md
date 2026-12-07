# TypeScript service template

**Not ready for use:** Service-image delivery is still being verified; full mutation testing is deferred. Track the remaining work in [the implementation plan](docs/IMPLEMENTATION-PLAN.md).

Public GitHub template for standalone TypeScript microservices, one repository per bounded context.

Use Node.js 26.13.0 and pnpm 12.27.0 to generate a service:

```sh
node generate.mjs orders-api github-owner ../orders-api
cd ../orders-api
pnpm install --frozen-lockfile --ignore-scripts
git config core.hooksPath .githooks
```

The arguments are the service name, GitHub owner and a destination whose parent exists. The generator validates names and refuses an existing destination. It customizes the package name and author and writes a standalone pnpm package and lockfile; see its `README.md` and `docs/DESIGN.md` for runtime configuration and RabbitMQ prerequisites.

Generated repositories call [service-workflows](https://github.com/feddericovonwernich/service-workflows) for their PR and local quality gate, manual mutation workflow, and image publishing. Set repository protection to require the central quality check and pull requests before merging.

Template PRs run the central quality gate directly against `template/`. Pushes to `main` and manual workflow dispatches build and publish that application as the template image without generating a service. Run `node --test generate.test.mjs` to verify generation.
