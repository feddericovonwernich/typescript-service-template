import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { connect, type ChannelModel, type ConfirmChannel } from "amqplib";
import type { FastifyInstance } from "fastify";
import { runner } from "node-pg-migrate";
import pg from "pg";
import type { PoolClient } from "pg";
import { createApp } from "./app.js";
import type { Config } from "./config.js";
import {
  dispatchOne,
  inInboxTransaction,
} from "./adapters/outbound/postgres/messaging.js";
import {
  declareTopology,
  publishConfirmed,
  publishEvent,
  UnroutableMessage,
} from "./adapters/outbound/rabbitmq/messaging.js";
import { runOutboxWorker } from "./adapters/outbound/outbox-worker.js";
import { consume, redriveOne } from "./adapters/inbound/messaging/consumer.js";
import {
  verifyBindings,
  verifyBrokerIdentity,
  verifyNoExtraBindings,
  verifyRetryPolicy,
} from "./adapters/inbound/messaging/policy.js";
import { queueNames } from "./application/messaging/contract.js";
import type { MessageHandler } from "./application/messaging/ports.js";

export interface ConsumerConfig<UnitOfWork> {
  handler: MessageHandler<UnitOfWork>;
  bindUnitOfWork: (client: PoolClient) => UnitOfWork;
}

async function closeResources(
  tasks: (() => Promise<unknown>)[],
): Promise<void> {
  const failures: unknown[] = [];
  for (const task of tasks) {
    try {
      await task();
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length > 0)
    throw new AggregateError(failures, "Resource shutdown failed");
}

async function prepareBroker(config: Config): Promise<{
  connection: ChannelModel;
  channel: ConfirmChannel;
  connectionName: string;
}> {
  const connectionName = `service-${randomUUID()}`;
  const connection = await connect(config.rabbitmqUrl, {
    clientProperties: { connection_name: connectionName },
  });
  connection.on("error", () => {
    console.error("RabbitMQ connection error");
  });
  try {
    const channel = await connection.createConfirmChannel();
    channel.on("error", () => {
      console.error("RabbitMQ channel error");
    });
    await verifyBrokerIdentity(
      config.rabbitmqManagementUrl,
      connectionName,
      config.rabbitmqVhost,
    );
    await declareTopology(channel, config.identity, config.eventBindings, () =>
      verifyNoExtraBindings(
        config.rabbitmqManagementUrl,
        config.rabbitmqVhost,
        config.identity,
        config.eventBindings,
      ),
    );
    await verifyRetryPolicy(
      config.rabbitmqManagementUrl,
      config.rabbitmqVhost,
      config.identity,
    );
    await verifyBindings(
      config.rabbitmqManagementUrl,
      config.rabbitmqVhost,
      config.identity,
      config.eventBindings,
    );
    return { connection, channel, connectionName };
  } catch (error) {
    await connection.close();
    throw error;
  }
}

export async function redriveDeadLetters(config: Config): Promise<number> {
  const { connection, channel } = await prepareBroker(config);
  let count = 0;
  try {
    while (
      await redriveOne(channel, config.identity, (...args) =>
        publishConfirmed(channel, ...args),
      )
    ) {
      count += 1;
    }
    return count;
  } finally {
    await closeResources([() => channel.close(), () => connection.close()]);
  }
}

export async function runService<UnitOfWork>(
  config: Config,
  stop: AbortSignal,
  consumer?: ConsumerConfig<UnitOfWork>,
): Promise<void> {
  if (stop.aborted) return;
  await runner({
    databaseUrl: config.databaseUrl,
    dir: fileURLToPath(new URL("../migrations", import.meta.url)),
    direction: "up",
    migrationsTable: "service_migrations",
    advisoryLockMode: "wait",
  });
  const pool = new pg.Pool({ connectionString: config.databaseUrl });
  let connection: ChannelModel | undefined;
  let channel: ConfirmChannel | undefined;
  let app: FastifyInstance | undefined;
  const workerStop = new AbortController();
  const signal = AbortSignal.any([stop, workerStop.signal]);
  let failed = false;
  try {
    await pool.query("SELECT 1");
    const broker = await prepareBroker(config);
    ({ connection, channel } = broker);
    const activeChannel = channel;
    const failure = Promise.withResolvers<never>();
    void failure.promise.catch(() => undefined);
    let closing = false;
    connection.on("error", () => {
      failure.reject(new Error("RabbitMQ connection failed"));
    });
    connection.on("close", () => {
      if (!closing) failure.reject(new Error("RabbitMQ connection closed"));
    });
    channel.on("error", () => {
      failure.reject(new Error("RabbitMQ channel failed"));
    });
    channel.on("close", () => {
      if (!closing) failure.reject(new Error("RabbitMQ channel closed"));
    });
    app = createApp(async () => {
      await pool.query("SELECT 1");
      await activeChannel.checkQueue(queueNames(config.identity).primary);
    });
    if (consumer) {
      await consume(activeChannel, {
        identity: config.identity,
        vhost: config.rabbitmqVhost,
        managementUrl: config.rabbitmqManagementUrl,
        connectionName: broker.connectionName,
        bindings: config.eventBindings,
        maxRetries: 3,
        services: {
          handle: (event) =>
            inInboxTransaction(pool, event, (client, message) =>
              consumer.handler.handle(message, consumer.bindUnitOfWork(client)),
            ),
          reportFailure: () => {
            console.error(
              "Message handler failed; delivery will be retried or dead-lettered",
            );
          },
          publish: (...args) => publishConfirmed(activeChannel, ...args),
        },
        onError: (error) => {
          // An unroutable republish names its queue; other errors may carry
          // connection details, so they are replaced.
          if (!closing)
            failure.reject(
              error instanceof UnroutableMessage
                ? error
                : new Error("RabbitMQ consumer failed"),
            );
        },
      });
    }
    await app.listen({ host: config.host, port: config.port });
    const worker = runOutboxWorker(
      () => dispatchOne(pool, (event) => publishEvent(activeChannel, event)),
      signal,
    );
    const stopped = Promise.withResolvers<undefined>();
    if (signal.aborted) stopped.resolve(undefined);
    else
      signal.addEventListener(
        "abort",
        () => {
          stopped.resolve(undefined);
        },
        { once: true },
      );
    try {
      await Promise.race([worker, stopped.promise, failure.promise]);
    } finally {
      closing = true;
      workerStop.abort();
      await Promise.allSettled([worker]);
    }
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    const tasks: (() => Promise<unknown>)[] = [];
    const openedApp = app;
    const openedChannel = channel;
    const openedConnection = connection;
    if (openedApp) tasks.push(() => openedApp.close());
    if (openedChannel) tasks.push(() => openedChannel.close());
    if (openedConnection) tasks.push(() => openedConnection.close());
    tasks.push(() => pool.end());
    // The failure that stopped the service stays the one reported: closing
    // can fail after it, as when the consumer is already closing the channel.
    await closeResources(tasks).catch((error: unknown) => {
      if (!failed) throw error;
      console.error("Resource shutdown also failed");
    });
  }
}
