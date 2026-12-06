# Service

Use Node.js 26.13.0 and npm 11.11.0 (`nvm use` if using nvm). Run `npm ci`, `npm run format`, `npm run lint`, `npm run typecheck`, `npm test`, `npm run build`, then `npm start`.

`HOST` defaults to `0.0.0.0`; `PORT` defaults to `3000` and must be a decimal integer from 1 to 65535. `GET /health/live` reports process liveness only. Readiness, PostgreSQL, RabbitMQ, telemetry, and business handlers are not implemented. `SIGINT` and `SIGTERM` close the server.
