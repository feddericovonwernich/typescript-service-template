// Builds the "every use case wired" side of the route invariance test
// (ADR-013). It mirrors what unwired declares, with a distinct rejecting stub
// for each function and plain objects for nested groups, so spreading,
// Object.keys and nested reads see wired use cases. Any property nothing
// declares, at any depth, is a callable stub too, and `in` always answers yes.

const rejecting = (path) => async () => {
  throw new Error(`${path} is a stub`);
};

// Property reads that look up a real member, and the ones that must stay
// absent so nothing mistakes a stub for a promise.
function read(target, key, path) {
  if (typeof key !== "string" || key in target) return Reflect.get(target, key);
  return key === "then" ? undefined : undeclared(`${path}.${key}`);
}

function undeclared(path) {
  return new Proxy(rejecting(path), {
    get: (target, key) => read(target, key, path),
    has: () => true,
  });
}

export function wiredLike(unwired, path = "useCases") {
  if (typeof unwired === "function") return rejecting(path);
  // null, undefined or a flag would read the same in both apps, so a route
  // that checks it would escape the comparison.
  if (typeof unwired !== "object" || unwired === null)
    throw new Error(
      `${path} must be a rejecting function or a group of them, not ${String(unwired)}`,
    );
  const wired = Object.fromEntries(
    Object.entries(unwired).map(([key, value]) => [
      key,
      wiredLike(value, `${path}.${key}`),
    ]),
  );
  return new Proxy(wired, {
    get: (target, key) => read(target, key, path),
    has: () => true,
  });
}

// What the gate's OpenAPI generation and Fastify's router see of an app.
export async function describedRoutes(app) {
  try {
    await app.ready();
    const routes = app.printRoutes({ commonPrefix: false });
    return { routes, paths: app.swagger().paths };
  } finally {
    await app.close();
  }
}
