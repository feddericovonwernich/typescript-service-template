import type { FastifyPluginCallback } from "fastify";

/**
 * The use cases the HTTP routes call. When a feature adds one, make this an
 * interface with one property per use case, for example
 * `export interface UseCases { placeOrder: (input: NewOrder) => Promise<Order>; }`.
 * `src/startup.ts` passes the wired use cases to `createApp`.
 */
export type UseCases = object;

/**
 * Each use case before `src/startup.ts` wires it, as when the quality gate
 * generates the OpenAPI description: give every property a function that
 * rejects, so its route answers 500, or a group of such functions. Never
 * `null`, `undefined` or a flag: the route invariance test refuses them.
 */
export const unwired: Readonly<UseCases> = Object.freeze({});

/**
 * Every feature's routes, one plugin factory each. `createApp` registers all
 * of them whether or not the use cases are wired, so the OpenAPI description
 * and its breaking-change check always see every route (ADR-013). Pass the use
 * cases to the routes; never choose routes by which use cases are wired.
 */
export const featureRoutes: readonly ((
  useCases: UseCases,
) => FastifyPluginCallback)[] = Object.freeze([]);
