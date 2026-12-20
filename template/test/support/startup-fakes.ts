import { EventEmitter } from "node:events";
import type { Mock } from "vitest";
import { vi } from "vitest";
import { sql } from "../contracts/postgres.ts";
import {
  binding,
  connection as visibleConnection,
  paths,
  retryQueue,
  streamQueueFlag,
} from "../contracts/rabbitmq-management.ts";
import { FakeChannel, type LogEntry } from "./fake-channel.ts";

// The fakes that stand in for RabbitMQ, Postgres, the migration runner and
// the HTTP app in test/unit/startup.test.ts, so startup.ts runs in-process.
// The mocked modules there read them from the StartupState of the running
// test, and every fake records what it is asked to do in state.log.

export interface OutboxRow {
  id: string;
  event_type: string;
  payload: Buffer;
}

// The socket options startup.ts passes to amqplib's connect.
export interface ConnectOptions {
  clientProperties: { connection_name: string };
}

export class FakeConnection extends EventEmitter {
  constructor(log: LogEntry[], channel: FakeChannel) {
    super();
    this.createConfirmChannel = vi.fn(async () => channel);
    this.close = vi.fn(async () => {
      log.push(["connection.close"]);
      this.emit("close");
    });
  }
  createConfirmChannel: Mock<() => Promise<FakeChannel>>;
  close: Mock<() => Promise<void>>;
}

interface FakeClient {
  query: Mock<
    (text: string) => Promise<{ rows: OutboxRow[]; rowCount?: number }>
  >;
  release: Mock<() => void>;
}

export interface FakePool {
  query: Mock<(text: string) => Promise<void>>;
  connect: Mock<() => Promise<FakeClient>>;
  end: Mock<() => Promise<void>>;
}

export interface StartupState {
  log: LogEntry[];
  channel: FakeChannel;
  connection: FakeConnection;
  connect: (url: string, options: ConnectOptions) => Promise<FakeConnection>;
  // The connection name startup.ts chose, as the broker would list it.
  connectionName: string;
  outbox: OutboxRow[];
  bindings: ReturnType<typeof binding>[];
  pool: FakePool;
  // The readiness check startup.ts gave createApp.
  readiness: () => Promise<void>;
}

export function createStartupState(): StartupState {
  const log: LogEntry[] = [];
  const channel = new FakeChannel(log);
  const connection = new FakeConnection(log, channel);
  const client: FakeClient = {
    query: vi.fn(async (text: string) => {
      if (text === sql.nextUnsent) {
        const row = state.outbox.shift();
        return { rows: row ? [row] : [] };
      }
      return { rows: [], rowCount: 1 };
    }),
    release: vi.fn(),
  };
  const state: StartupState = {
    log,
    channel,
    connection,
    connect: async (url, options) => {
      log.push(["connect", url]);
      state.connectionName = options.clientProperties.connection_name;
      return connection;
    },
    connectionName: "",
    outbox: [],
    bindings: [binding("order.created")],
    pool: {
      query: vi.fn(async (text: string) => {
        log.push(["pool.query", text]);
      }),
      connect: vi.fn(async () => client),
      end: vi.fn(async () => {
        log.push(["pool.end"]);
      }),
    },
    readiness: () => Promise.reject(new Error("createApp was not called")),
  };
  return state;
}

// Answers the management API requests startup.ts makes, from state.
export function stubManagementApi(state: StartupState, primary: string): void {
  const routes: Record<string, () => unknown> = {
    [paths.connections]: () => [visibleConnection(state.connectionName)],
    [paths.featureFlags]: () => [streamQueueFlag],
    [paths.queue("/", `${primary}.retry`)]: () => retryQueue(primary),
    [paths.bindings("/", primary)]: () => state.bindings,
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string | URL) => {
      const { pathname } = new URL(url);
      const route = routes[pathname];
      if (!route) throw new Error(`no fake management route for ${pathname}`);
      return Response.json(route());
    }),
  );
}
