// What the fast tests assume about the RabbitMQ management API. Fakes in test/unit/ answer these
// paths with these shapes; test/rabbitmq-management.test.mjs checks that a real broker serves the
// same paths with responses that contain them. Build fake responses from here, and add a field
// here (not inline in a fake) when an adapter starts reading it.
export const paths = {
  connections: "/api/connections",
  featureFlags: "/api/feature-flags",
  queue: (vhost, name) =>
    `/api/queues/${encodeURIComponent(vhost)}/${encodeURIComponent(name)}`,
  bindings: (vhost, name) => `${paths.queue(vhost, name)}/bindings`,
};

// One entry of GET /api/connections.
export const connection = (name, vhost = "/") => ({
  client_properties: { connection_name: name },
  vhost,
});

// The entry of GET /api/feature-flags that the retry policy check needs.
export const streamQueueFlag = { name: "stream_queue", state: "enabled" };

// The policy operators apply to retry queues (rabbitmqctl set_policy ... --apply-to quorum_queues).
export const retryPolicyDefinition = {
  "dead-letter-strategy": "at-least-once",
  overflow: "reject-publish",
  // Stryker disable next-line StringLiteral: the container test writes this value and reads it back, and the
  // retry queue's own x-dead-letter-exchange argument overrides it, so no broker answer depends on it.
  "dead-letter-exchange": "",
};

// The arguments declareTopology gives a retry queue, as GET /api/queues/<vhost>/<name> reports them.
export const retryQueueArguments = (primary) => ({
  "x-queue-type": "quorum",
  "x-dead-letter-exchange": "",
  "x-dead-letter-routing-key": primary,
});

// GET /api/queues/<vhost>/<retry queue> once the policy applies.
export const retryQueue = (primary) => ({
  arguments: retryQueueArguments(primary),
  effective_policy_definition: retryPolicyDefinition,
});

// The entry every queue has in GET /api/queues/<vhost>/<queue>/bindings: the default exchange
// binds each queue under its own name. The binding check must skip it.
export const defaultExchangeBinding = (queue) => ({
  source: "",
  routing_key: queue,
  arguments: {},
});

// One entry of GET /api/queues/<vhost>/<primary queue>/bindings from the service exchange.
export const binding = (routingKey) => ({
  source: "service.events",
  routing_key: routingKey,
  arguments: {},
});
