import swagger from "@fastify/swagger";
import { metrics, trace, type Span } from "@opentelemetry/api";
import Fastify from "fastify";
import type { FastifyInstance } from "fastify";
import {
  featureRoutes,
  unwired,
  type UseCases,
} from "./adapters/inbound/http/routes.js";

/**
 * The service's HTTP app. Every route is registered whatever is wired: the
 * quality gate builds the OpenAPI description from `createApp(checkReadiness)`
 * alone. Add feature routes in `src/adapters/inbound/http/routes.ts`.
 */
export function createApp(
  checkReadiness: () => Promise<void>,
  useCases: UseCases = unwired,
): FastifyInstance {
  const app = Fastify({ logger: true });
  const spans = new WeakMap<object, Span>();
  const tracer = trace.getTracer("service-http");
  const requests = metrics
    .getMeter("service-http")
    .createCounter("http.server.requests");
  app.addHook("onRequest", (request, _reply, done) => {
    spans.set(request, tracer.startSpan(`${request.method} request`));
    done();
  });
  app.addHook("onResponse", (request, reply, done) => {
    const span = spans.get(request);
    span?.setAttribute("http.response.status_code", reply.statusCode);
    span?.end();
    spans.delete(request);
    requests.add(1, { "http.response.status_code": reply.statusCode });
    done();
  });
  void app.register(swagger, {
    openapi: { info: { title: "Service API", version: "1.0.0" } },
  });
  void app.register((routes, _options, done) => {
    routes.get(
      "/health/live",
      {
        schema: {
          response: {
            200: {
              type: "object",
              required: ["status"],
              properties: { status: { type: "string", const: "ok" } },
            },
          },
        },
      },
      () => ({ status: "ok" }),
    );
    routes.get(
      "/health/ready",
      {
        schema: {
          response: {
            200: {
              type: "object",
              required: ["status"],
              properties: { status: { type: "string", const: "ok" } },
            },
            503: {
              type: "object",
              required: ["status"],
              properties: { status: { type: "string", const: "not_ready" } },
            },
          },
        },
      },
      async (_request, reply) => {
        try {
          await checkReadiness();
          return { status: "ok" };
        } catch {
          return reply.code(503).send({ status: "not_ready" });
        }
      },
    );
    done();
  });
  for (const routes of featureRoutes) void app.register(routes(useCases));
  return app;
}
