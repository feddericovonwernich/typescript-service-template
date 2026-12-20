import {
  execFileSync,
  spawn,
  type ChildProcessByStdio,
} from "node:child_process";
import { createServer } from "node:net";
import { once } from "node:events";
import type { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import {
  PostgreSqlContainer,
  type StartedPostgreSqlContainer,
} from "@testcontainers/postgresql";
import {
  RabbitMQContainer,
  type StartedRabbitMQContainer,
} from "@testcontainers/rabbitmq";
import { test, expect, vi } from "vitest";

// Distinctive credentials, so any appearance in the output is a leak, not a coincidence.
const DB_PASSWORD = "db-pw-7f3e91c2";
const MQ_PASSWORD = "mq-pw-4b8d25a6";
const OTLP_PASSWORD = "otlp-pw-c19e5f07";
const SECRETS = [DB_PASSWORD, MQ_PASSWORD, OTLP_PASSWORD];
const root = fileURLToPath(new URL("../", import.meta.url));

async function freePort(): Promise<number> {
  const listener = createServer().listen(0, "127.0.0.1");
  await once(listener, "listening");
  const address = listener.address();
  if (address === null || typeof address === "string")
    throw new Error("expected a TCP listener address");
  await new Promise<void>((resolve) => {
    listener.close(() => {
      resolve();
    });
  });
  return address.port;
}

interface StartedService {
  child: ChildProcessByStdio<null, Readable, Readable>;
  output: { text: string };
  exited: Promise<[code: number | null, signal: NodeJS.Signals | null]>;
}

// The production entrypoint (the image runs node dist/main.js), with all output captured.
function startService(env: Record<string, string>): StartedService {
  const child = spawn(process.execPath, ["dist/main.js"], {
    cwd: root,
    env: { PATH: process.env["PATH"], ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const output = { text: "" };
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding("utf8");
    stream.on("data", (chunk: string) => {
      output.text += chunk;
    });
  }
  // "close" fires only after the process exited and both pipes drained.
  const exited = new Promise<[number | null, NodeJS.Signals | null]>(
    (resolve) => {
      child.once("close", (code, signal) => {
        resolve([code, signal]);
      });
    },
  );
  return { child, output, exited };
}

// Bounds a wait for a child to finish; the timer starts when the wait does.
async function waitForClose(
  started: StartedService,
  ms = 60_000,
): Promise<[number | null, NodeJS.Signals | null]> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      started.exited,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error("service did not exit in time"));
        }, ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function expectNoSecrets(text: string): void {
  for (const secret of SECRETS) expect(text).not.toContain(secret);
  expect(text).not.toMatch(/[a-z]+:\/\/[^\s/]+:[^\s@]+@/i);
}

test("service logs never contain credentials from its configuration", async () => {
  execFileSync(
    process.execPath,
    [
      fileURLToPath(
        new URL("../node_modules/typescript/bin/tsc", import.meta.url),
      ),
      "-p",
      "tsconfig.json",
    ],
    { cwd: root },
  );
  let postgres: StartedPostgreSqlContainer | undefined;
  let rabbit: StartedRabbitMQContainer | undefined;
  let service: StartedService | undefined;
  let failing: StartedService | undefined;
  const captured: string[] = [];
  try {
    postgres = await new PostgreSqlContainer("postgres:17.2-alpine")
      .withUsername("logcheck")
      .withPassword(DB_PASSWORD)
      .start();
    rabbit = await new RabbitMQContainer("rabbitmq:4.1.0-management-alpine")
      .withEnvironment({
        RABBITMQ_DEFAULT_USER: "logcheck",
        RABBITMQ_DEFAULT_PASS: MQ_PASSWORD,
      })
      .start();
    const policy = await rabbit.exec([
      "rabbitmqctl",
      "set_policy",
      "safe-retry",
      "^service\\..*\\.messages\\.retry$",
      '{"dead-letter-strategy":"at-least-once","overflow":"reject-publish","dead-letter-exchange":""}',
      "--apply-to",
      "quorum_queues",
    ]);
    expect(policy.exitCode).toBe(0);
    const amqp = new URL(rabbit.getAmqpUrl());
    amqp.username = "logcheck";
    amqp.password = MQ_PASSWORD;
    const port = await freePort();
    const env = {
      SERVICE_HOST: "127.0.0.1",
      SERVICE_PORT: String(port),
      SERVICE_IDENTITY: "logcheck",
      SERVICE_DATABASE_URL: postgres.getConnectionUri(),
      SERVICE_RABBITMQ_URL: amqp.toString(),
      SERVICE_RABBITMQ_MANAGEMENT_URL: `http://logcheck:${MQ_PASSWORD}@${rabbit.getHost()}:${String(rabbit.getMappedPort(15672))}`,
      // Nothing listens here, so trace and metric exports fail too.
      SERVICE_OTLP_ENDPOINT: `http://otlp:${OTLP_PASSWORD}@127.0.0.1:${String(await freePort())}`,
    };
    for (const name of [
      "SERVICE_DATABASE_URL",
      "SERVICE_RABBITMQ_URL",
    ] as const) {
      expect(SECRETS.some((secret) => env[name].includes(secret))).toBe(true);
    }

    // Startup, liveness, readiness and an unknown route, then a graceful stop.
    service = startService(env);
    await vi.waitFor(
      async () => {
        const response = await fetch(
          `http://127.0.0.1:${String(port)}/health/ready`,
        );
        expect(response.status).toBe(200);
      },
      { timeout: 60_000, interval: 250 },
    );
    expect(
      (await fetch(`http://127.0.0.1:${String(port)}/health/live`)).status,
    ).toBe(200);
    expect(
      (await fetch(`http://127.0.0.1:${String(port)}/missing`)).status,
    ).toBe(404);
    service.child.kill("SIGTERM");
    await waitForClose(service);
    captured.push(service.output.text);
    // Proves the capture works: Fastify logged the requests.
    expect(service.output.text).toContain("/health/ready");

    // Failure path: the database rejects the configured credentials.
    failing = startService({
      ...env,
      SERVICE_PORT: String(await freePort()),
      SERVICE_DATABASE_URL: postgres
        .getConnectionUri()
        .replace(DB_PASSWORD, `wrong-${DB_PASSWORD}`),
    });
    const [code] = await waitForClose(failing);
    expect(code).toBe(1);
    captured.push(failing.output.text);
    expect(failing.output.text).toContain("Service failed");
  } finally {
    for (const started of [service, failing]) {
      if (started?.child.exitCode === null) {
        started.child.kill("SIGKILL");
        await waitForClose(started, 10_000).catch(() => undefined);
      }
    }
    await rabbit?.stop();
    await postgres?.stop();
  }
  for (const text of captured) expectNoSecrets(text);
}, 240_000);
