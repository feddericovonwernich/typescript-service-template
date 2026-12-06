# TypeScript service generator

Use Node.js 26.13.0 and npm 11.11.0. From this checkout:

```sh
node generate.mjs orders-api example-owner ../orders-api
cd ../orders-api
npm ci
npm run format
npm run lint
npm run typecheck
npm test
npm run build
npm start
```

The generator takes a service name (1–214 lowercase letters or digits separated by single hyphens), a GitHub owner (1–39 letters or digits separated by single hyphens), and a destination whose parent exists. It refuses an existing destination. The owner becomes the package author; generated services are private, standalone npm packages. Run `node --test generate.test.mjs` to test generation.

`HOST` defaults to `0.0.0.0`; `PORT` defaults to `3000` and must be a decimal integer from 1 to 65535. `GET /health/live` is process liveness only. There is no readiness endpoint, database, broker, messaging, telemetry, or business handler yet. Integrate those before relying on dependency readiness. `SIGINT` and `SIGTERM` close the Fastify server.
