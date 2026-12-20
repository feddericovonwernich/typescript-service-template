// Builds the "every use case wired" side of the route invariance test
// (ADR-013). It mirrors what unwired declares, with a distinct rejecting stub
// for each function and plain objects for nested groups, so spreading,
// Object.keys and nested reads see wired use cases. Any property nothing
// declares, at any depth, is a callable stub too, and `in` always answers yes.
import type { UseCases } from "../../src/adapters/inbound/http/routes.ts";
import type { createApp } from "../../src/app.ts";

/**
 * A wired use case as a route reads it: every name reads as another one
 * (possibly absent, under noUncheckedIndexedAccess), and calling it rejects.
 * Declared groups are plain objects and declared leaves plain functions; only
 * undeclared names are both, but the routes may read any of them either way.
 */
export interface WiredUseCase extends WiredUseCases {
  (): Promise<never>;
}

/** The use cases wiredLike builds, keyed by name. */
export interface WiredUseCases {
  readonly [key: string]: WiredUseCase;
}

const rejecting = (path: string) => async (): Promise<never> => {
  throw new Error(`${path} is a stub`);
};

// A route may read any name of a wired use case and call it. TypeScript cannot
// describe a function or proxy that answers every name, so each stub and group
// is cast to WiredUseCase here, once.
const asWired = (value: object): WiredUseCase => value as WiredUseCase;

// Property reads that look up a real member, and the ones that must stay
// absent so nothing mistakes a stub for a promise.
function read(target: object, key: string | symbol, path: string): unknown {
  if (typeof key !== "string" || key in target) return Reflect.get(target, key);
  return key === "then" ? undefined : undeclared(`${path}.${key}`);
}

function undeclared(path: string): WiredUseCase {
  return new Proxy(asWired(rejecting(path)), {
    get: (target, key) => read(target, key, path),
    has: () => true,
  });
}

/**
 * Every use case unwired declares, wired with a stub of the same shape, and
 * any other name a route reads wired too. Its type is the one it was given,
 * so it can be passed to createApp in place of the real use cases.
 */
export function wiredLike<Declared>(
  unwired: Declared,
): Declared & WiredUseCase {
  // A stub has the declared shape: each leaf accepts any arguments and
  // returns a promise that never resolves to a value, so the cast holds.
  return mirror(unwired, "useCases") as Declared & WiredUseCase;
}

/**
 * Use cases for a test that mocks routes.ts with a feature of its own. Type
 * them as that feature's shape where they are made; they then stand in for
 * the UseCases a service declares, which the mocked routes never read. A
 * guard rather than a cast: in the template UseCases is still `object`,
 * where a cast would be flagged as unnecessary, and once a feature declares
 * it a cast would be required. ADR-014 lists this, with wiredLike's Proxy,
 * as the casts tests may make beyond partial library fakes.
 */
const standsInForUseCases = (value: object): value is UseCases =>
  typeof value === "object";

export function mockedUseCases(useCases: object): UseCases {
  if (!standsInForUseCases(useCases)) throw new Error("unreachable");
  return useCases;
}

function mirror(unwired: unknown, path: string): WiredUseCase {
  if (typeof unwired === "function") return asWired(rejecting(path));
  // null, undefined or a flag would read the same in both apps, so a route
  // that checks it would escape the comparison.
  if (typeof unwired !== "object" || unwired === null)
    throw new Error(
      `${path} must be a rejecting function or a group of them, not ${String(unwired)}`,
    );
  const wired: WiredUseCases = Object.fromEntries(
    Object.entries(unwired).map(([key, value]) => [
      key,
      mirror(value, `${path}.${key}`),
    ]),
  );
  return asWired(
    new Proxy(wired, {
      get: (target, key) => read(target, key, path),
      has: () => true,
    }),
  );
}

// What the gate's OpenAPI generation and Fastify's router see of an app.
export async function describedRoutes(app: ReturnType<typeof createApp>) {
  try {
    await app.ready();
    const routes = app.printRoutes({ commonPrefix: false });
    return { routes, paths: app.swagger().paths };
  } finally {
    await app.close();
  }
}
