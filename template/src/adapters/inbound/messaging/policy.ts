import { setTimeout as delay } from "node:timers/promises";
import { queueNames } from "../../../application/messaging/contract.js";

async function managementGet(
  managementUrl: string,
  path: string,
  allowMissing = false,
): Promise<unknown> {
  const base = new URL(managementUrl);
  const authorization = `Basic ${Buffer.from(`${decodeURIComponent(base.username)}:${decodeURIComponent(base.password)}`).toString("base64")}`;
  base.username = "";
  base.password = "";
  const response = await fetch(new URL(path, base), {
    headers: { authorization },
    signal: AbortSignal.timeout(5000),
  });
  if (allowMissing && response.status === 404) return undefined;
  if (!response.ok) throw new Error("Management request failed");
  return response.json();
}

export async function verifyBrokerIdentity(
  managementUrl: string,
  connectionName: string,
  vhost: string,
): Promise<void> {
  try {
    if (connectionName === "") throw new Error("Missing connection identity");
    const deadline = Date.now() + 15000;
    for (;;) {
      const connections = await managementGet(
        managementUrl,
        "/api/connections",
      );
      if (!Array.isArray(connections)) throw new Error("Invalid connections");
      const matches = (connections as unknown[]).filter(
        (connection) =>
          typeof connection === "object" &&
          connection !== null &&
          "client_properties" in connection &&
          typeof connection.client_properties === "object" &&
          connection.client_properties !== null &&
          "connection_name" in connection.client_properties &&
          connection.client_properties.connection_name === connectionName,
      );
      if (matches.length > 1) throw new Error("Ambiguous connection identity");
      if (matches.length === 1) {
        const match = matches[0];
        if (
          typeof match !== "object" ||
          match === null ||
          !("vhost" in match) ||
          match.vhost !== vhost
        )
          throw new Error("Connection vhost mismatch");
        return;
      }
      if (Date.now() >= deadline) throw new Error("Connection not visible");
      await delay(200);
    }
  } catch {
    throw new Error(
      "RabbitMQ management and AMQP connection identity verification failed",
    );
  }
}

export async function verifyRetryPolicy(
  managementUrl: string,
  vhost: string,
  identity: string,
): Promise<void> {
  const queues = queueNames(identity);
  try {
    const flags = await managementGet(managementUrl, "/api/feature-flags");
    if (
      !Array.isArray(flags) ||
      !(flags as unknown[]).some(
        (flag) =>
          typeof flag === "object" &&
          flag !== null &&
          "name" in flag &&
          flag.name === "stream_queue" &&
          "state" in flag &&
          flag.state === "enabled",
      )
    )
      throw new Error("Feature flag unavailable");
    const deadline = Date.now() + 10000;
    for (;;) {
      const details = await managementGet(
        managementUrl,
        `/api/queues/${encodeURIComponent(vhost)}/${encodeURIComponent(queues.retry)}`,
        true,
      );
      if (details !== undefined) {
        if (
          !details ||
          typeof details !== "object" ||
          !("arguments" in details)
        )
          throw new Error("Invalid queue");
        const args = details.arguments;
        if (
          typeof args !== "object" ||
          args === null ||
          !("x-queue-type" in args) ||
          args["x-queue-type"] !== "quorum" ||
          !("x-dead-letter-exchange" in args) ||
          args["x-dead-letter-exchange"] !== "" ||
          !("x-dead-letter-routing-key" in args) ||
          args["x-dead-letter-routing-key"] !== queues.primary ||
          ("x-overflow" in args && args["x-overflow"] !== "reject-publish") ||
          ("x-dead-letter-strategy" in args &&
            args["x-dead-letter-strategy"] !== "at-least-once")
        )
          throw new Error("Invalid retry arguments");
        if (
          "effective_policy_definition" in details &&
          details.effective_policy_definition !== null &&
          details.effective_policy_definition !== undefined
        ) {
          const policy = details.effective_policy_definition;
          if (typeof policy !== "object")
            throw new Error("Invalid retry policy");
          if (Object.keys(policy).length === 0) {
            if (Date.now() >= deadline)
              throw new Error("Retry policy not visible");
            await delay(200);
            continue;
          }
          if (
            !("dead-letter-strategy" in policy) ||
            policy["dead-letter-strategy"] !== "at-least-once" ||
            !("overflow" in policy) ||
            policy.overflow !== "reject-publish" ||
            !("dead-letter-exchange" in policy) ||
            policy["dead-letter-exchange"] !== ""
          )
            throw new Error("Invalid retry policy");
          return;
        }
      }
      if (Date.now() >= deadline) throw new Error("Retry policy not visible");
      await delay(200);
    }
  } catch {
    throw new Error("RabbitMQ retry policy verification failed");
  }
}

async function checkBindings(
  managementUrl: string,
  vhost: string,
  identity: string,
  bindings: string[],
  requireAll: boolean,
): Promise<void> {
  try {
    const queue = queueNames(identity).primary;
    const deadline = Date.now() + 10000;
    for (;;) {
      const result = await managementGet(
        managementUrl,
        `/api/queues/${encodeURIComponent(vhost)}/${encodeURIComponent(queue)}/bindings`,
        true,
      );
      if (result !== undefined) {
        if (!Array.isArray(result)) throw new Error("Invalid bindings");
        const found = new Set<string>();
        for (const binding of result as unknown[]) {
          if (
            typeof binding !== "object" ||
            binding === null ||
            !("source" in binding) ||
            typeof binding.source !== "string"
          )
            throw new Error("Invalid binding");
          if (binding.source !== "service.events") continue;
          if (
            !("routing_key" in binding) ||
            typeof binding.routing_key !== "string" ||
            !bindings.includes(binding.routing_key) ||
            !("arguments" in binding) ||
            typeof binding.arguments !== "object" ||
            binding.arguments === null ||
            Array.isArray(binding.arguments) ||
            Object.keys(binding.arguments).length !== 0
          )
            throw new Error("Unexpected binding");
          found.add(binding.routing_key);
        }
        if (!requireAll || bindings.every((binding) => found.has(binding)))
          return;
      }
      if (Date.now() >= deadline) throw new Error("Bindings not visible");
      await delay(200);
    }
  } catch {
    throw new Error(
      "RabbitMQ binding verification failed; coordinate replicas and reconcile service.events bindings before startup",
    );
  }
}

export async function verifyNoExtraBindings(
  managementUrl: string,
  vhost: string,
  identity: string,
  bindings: string[],
): Promise<void> {
  await checkBindings(managementUrl, vhost, identity, bindings, false);
}

export async function verifyBindings(
  managementUrl: string,
  vhost: string,
  identity: string,
  bindings: string[],
): Promise<void> {
  await checkBindings(managementUrl, vhost, identity, bindings, true);
}
