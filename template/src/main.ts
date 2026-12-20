import { UnroutableMessage } from "./adapters/outbound/rabbitmq/messaging.js";
import { loadConfig } from "./config.js";
import { redriveDeadLetters, runService } from "./startup.js";
import { startTelemetry } from "./telemetry.js";

async function main(): Promise<void> {
  const config = loadConfig(process.env);
  const telemetry = startTelemetry(config.otlpEndpoint, config.identity);
  const stop = new AbortController();
  process.once("SIGINT", () => {
    stop.abort();
  });
  process.once("SIGTERM", () => {
    stop.abort();
  });
  try {
    if (process.argv.includes("--redrive-dead-letters")) {
      const count = await redriveDeadLetters(config);
      console.log(`Redrove ${String(count)} dead-letter messages`);
    } else {
      await runService(config, stop.signal);
    }
  } finally {
    await telemetry.shutdown();
  }
}

main().catch((error: unknown) => {
  // Error messages can carry connection details, so only errors whose
  // message is known to be safe are printed in full.
  console.error(
    "Service failed:",
    error instanceof UnroutableMessage
      ? `${error.name}: ${error.message}`
      : error instanceof Error
        ? error.name
        : "unknown error",
  );
  process.exitCode = 1;
});
