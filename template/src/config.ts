import { readFileSync } from "node:fs";

export interface Config {
  host: string;
  port: number;
  identity: string;
  eventBindings: string[];
  databaseUrl: string;
  rabbitmqUrl: string;
  rabbitmqVhost: string;
  rabbitmqManagementUrl: string;
  otlpEndpoint: string;
}

function requiredUrl(
  env: NodeJS.ProcessEnv,
  name: string,
  protocols: readonly string[],
): string {
  const value = env[name];
  if (value === undefined || value === "")
    throw new Error(`${name} is required`);
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${name} must be a valid URL`);
  }
  if (!protocols.includes(url.protocol) || url.hostname === "") {
    throw new Error(`${name} has an unsupported URL`);
  }
  return value;
}

export function loadConfig(env: NodeJS.ProcessEnv): Config {
  const host = env["SERVICE_HOST"] ?? "0.0.0.0";
  if (host.trim() === "") throw new Error("SERVICE_HOST must not be empty");
  const rawPort = env["SERVICE_PORT"] ?? "8080";
  const port = Number(rawPort);
  if (
    !/^[0-9]+$/.test(rawPort) ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535
  ) {
    throw new Error("SERVICE_PORT must be an integer between 1 and 65535");
  }
  const manifest: unknown = JSON.parse(
    readFileSync(new URL("../package.json", import.meta.url), "utf8"),
  );
  if (
    typeof manifest !== "object" ||
    manifest === null ||
    !("name" in manifest) ||
    typeof manifest.name !== "string"
  ) {
    throw new Error("Package name is required for the service identity");
  }
  const identity = env["SERVICE_IDENTITY"] ?? manifest.name;
  if (identity.length > 214 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(identity)) {
    throw new Error("SERVICE_IDENTITY must be a valid service name");
  }
  const rawBindings = env["SERVICE_EVENT_BINDINGS"] ?? "";
  const eventBindings =
    rawBindings === ""
      ? []
      : rawBindings.split(",").map((binding) => binding.trim());
  if (
    eventBindings.some(
      (binding) =>
        binding === "" ||
        binding.includes("\0") ||
        Buffer.byteLength(binding, "utf8") > 255,
    )
  ) {
    throw new Error("SERVICE_EVENT_BINDINGS contains an invalid binding");
  }
  const rabbitmqUrl = requiredUrl(env, "SERVICE_RABBITMQ_URL", [
    "amqp:",
    "amqps:",
  ]);
  const pathname = new URL(rabbitmqUrl).pathname;
  let rabbitmqVhost: string;
  try {
    rabbitmqVhost =
      pathname === "" ? "/" : decodeURIComponent(pathname.slice(1));
  } catch {
    throw new Error("SERVICE_RABBITMQ_URL has an invalid virtual host");
  }
  if (rabbitmqVhost === "") {
    throw new Error("SERVICE_RABBITMQ_URL has an empty virtual host");
  }
  return {
    host,
    port,
    identity,
    eventBindings,
    databaseUrl: requiredUrl(env, "SERVICE_DATABASE_URL", [
      "postgres:",
      "postgresql:",
    ]),
    rabbitmqUrl,
    rabbitmqVhost,
    rabbitmqManagementUrl: requiredUrl(env, "SERVICE_RABBITMQ_MANAGEMENT_URL", [
      "http:",
      "https:",
    ]),
    otlpEndpoint: requiredUrl(env, "SERVICE_OTLP_ENDPOINT", [
      "http:",
      "https:",
    ]),
  };
}
