// What the fast tests assume about the RabbitMQ management API. Fakes in test/unit/ answer these
// paths with these shapes; test/rabbitmq-management.test.ts checks that a real broker serves the
// same paths with responses that contain them. Build fake responses from here, and add a field
// here (not inline in a fake) when an adapter starts reading it.
export const paths = {
  connections: "/api/connections",
  featureFlags: "/api/feature-flags",
  queue: (vhost: string, name: string): string =>
    `/api/queues/${encodeURIComponent(vhost)}/${encodeURIComponent(name)}`,
  bindings: (vhost: string, name: string): string =>
    `${paths.queue(vhost, name)}/bindings`,
};

// One entry of GET /api/connections.
export const connection = (name: string, vhost = "/") => ({
  client_properties: { connection_name: name },
  vhost,
});

// The entry of GET /api/feature-flags that the retry policy check needs.
export const streamQueueFlag = { name: "stream_queue", state: "enabled" };

// The policy operators apply to retry queues (rabbitmqctl set_policy ... --apply-to quorum_queues).
export const retryPolicyDefinition = {
  "dead-letter-strategy": "at-least-once",
  overflow: "reject-publish",
  "dead-letter-exchange": "",
};

// The arguments declareTopology gives a retry queue, as GET /api/queues/<vhost>/<name> reports them.
export const retryQueueArguments = (primary: string) => ({
  "x-queue-type": "quorum",
  "x-dead-letter-exchange": "",
  "x-dead-letter-routing-key": primary,
});

// GET /api/queues/<vhost>/<retry queue> once the policy applies.
export const retryQueue = (primary: string) => ({
  arguments: retryQueueArguments(primary),
  effective_policy_definition: retryPolicyDefinition,
});

// The entry every queue has in GET /api/queues/<vhost>/<queue>/bindings: the default exchange
// binds each queue under its own name. The binding check must skip it.
export const defaultExchangeBinding = (queue: string) => ({
  source: "",
  routing_key: queue,
  arguments: {},
});

// One entry of GET /api/queues/<vhost>/<primary queue>/bindings from the service exchange.
export const binding = (routingKey: string) => ({
  source: "service.events",
  routing_key: routingKey,
  arguments: {},
});
