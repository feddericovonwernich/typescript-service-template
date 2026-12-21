# Adding a feature

This guide walks through a small feature, from contract to tests, to show where each piece goes. The example service takes orders:

- `POST /orders` validates an order, then stores it together with an `orders.order-placed` event in its outbox, in one transaction. The outbox dispatcher publishes the event to RabbitMQ afterwards.
- When the billing service publishes `billing.payment-confirmed`, this service marks the order paid.

The code below was built in a freshly generated service, where it passes the typecheck, lint, formatting, the guards, contract mutation and the [central quality gate](https://github.com/fvw-development-center/service-workflows/blob/main/docs/QUALITY-POLICY.md). Replace the names with your own. [The service design](DESIGN.md) explains the terms used here.

## 1. Define the events

Events are Protobuf messages in `proto/`, one folder per area and version. An event this service publishes is its contract with other services; an event it consumes is a copy of another service's contract.

`proto/orders/v1/orders.proto`:

```proto
syntax = "proto3";

package orders.v1;

// Published by this service when an order is placed.
message OrderPlaced {
  string order_id = 1;
  string item = 2;
  int32 quantity = 3;
}
```

`proto/billing/v1/payments.proto`:

```proto
syntax = "proto3";

package billing.v1;

// Published by the billing service. Copied here because this service consumes it.
message PaymentConfirmed {
  string order_id = 1;
}
```

`pnpm run proto:generate` (also run by `pnpm test`, `typecheck` and `build`) generates TypeScript for them in `src/contracts/generated/`.

## 2. Add a migration

Migrations are SQL files in `migrations/`, numbered in order. They run on startup.

`migrations/002_orders.sql`:

```sql
CREATE TABLE IF NOT EXISTS orders (
  id text PRIMARY KEY,
  item text NOT NULL,
  quantity integer NOT NULL CHECK (quantity > 0),
  paid boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);
```

## 3. Write the business rules (domain)

The domain is plain TypeScript: no database, no HTTP, no RabbitMQ. Create `src/domain/` for it.

`src/domain/order.ts`:

```ts
export interface Order {
  id: string;
  item: string;
  quantity: number;
}

// The largest quantity the orders table (integer) and the event (int32) can hold.
export const MAX_QUANTITY = 2147483647;

export class InvalidOrder extends Error {}

export function newOrder(id: string, item: string, quantity: number): Order {
  if (item.trim() === "") throw new InvalidOrder("An order needs an item");
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > MAX_QUANTITY) {
    throw new InvalidOrder(
      `Quantity must be a whole number from 1 to ${String(MAX_QUANTITY)}`,
    );
  }
  return { id, item, quantity };
}
```

## 4. Write the use cases and their ports (application)

A use case runs the business rules and says, through _ports_ (interfaces), what it needs from the outside. Here it needs one transaction in which it can save orders, mark them paid and publish events.

`src/application/orders/ports.ts`:

```ts
import type { Order } from "../../domain/order.js";
import type { EventMessage } from "../messaging/contract.js";

// What the orders use cases need from one database transaction.
export interface OrdersUnitOfWork {
  saveOrder: (order: Order) => Promise<void>;
  markPaid: (orderId: string) => Promise<void>;
  publish: (event: EventMessage) => Promise<void>;
}

// Runs work in one transaction: everything commits together or nothing does.
export interface Transactions<UnitOfWork> {
  run: <T>(work: (unitOfWork: UnitOfWork) => Promise<T>) => Promise<T>;
}
```

Placing an order saves it and writes its event to the outbox in the same transaction. If the transaction fails, neither is kept. If it commits, the dispatcher publishes the event afterwards, at least once:

`src/application/orders/place-order.ts`:

```ts
import { randomUUID } from "node:crypto";
import { create, toBinary } from "@bufbuild/protobuf";
import { OrderPlacedSchema } from "../../contracts/generated/orders/v1/orders_pb.js";
import { newOrder, type Order } from "../../domain/order.js";
import type { OrdersUnitOfWork, Transactions } from "./ports.js";

export async function placeOrder(
  transactions: Transactions<OrdersUnitOfWork>,
  input: { item: string; quantity: number },
): Promise<Order> {
  const order = newOrder(randomUUID(), input.item, input.quantity);
  await transactions.run(async (unitOfWork) => {
    await unitOfWork.saveOrder(order);
    await unitOfWork.publish({
      id: randomUUID(),
      type: "orders.order-placed",
      payload: Buffer.from(
        toBinary(
          OrderPlacedSchema,
          create(OrderPlacedSchema, {
            orderId: order.id,
            item: order.item,
            quantity: order.quantity,
          }),
        ),
      ),
    });
  });
  return order;
}
```

The event handler is a `MessageHandler`. The consumer gives it a unit of work bound to the same transaction that records the message in the inbox, so a redelivered message has no effect. A handler that throws rolls that transaction back and sends the message to the retry queue, and after three retries to the dead-letter queue:

`src/application/orders/payment-confirmed.ts`:

```ts
import { fromBinary } from "@bufbuild/protobuf";
import { PaymentConfirmedSchema } from "../../contracts/generated/billing/v1/payments_pb.js";
import type { MessageHandler } from "../messaging/ports.js";
import type { OrdersUnitOfWork } from "./ports.js";

export const paymentConfirmed: MessageHandler<OrdersUnitOfWork> = {
  async handle(event, unitOfWork) {
    if (event.type !== "billing.payment-confirmed") {
      throw new Error(`Unexpected event type ${event.type}`);
    }
    const message = fromBinary(PaymentConfirmedSchema, event.payload);
    await unitOfWork.markPaid(message.orderId);
  },
};
```

## 5. Implement the ports (outbound adapter)

The PostgreSQL adapter implements the ports. Publishing goes through `enqueue`, which writes the outbox row in the caller's transaction. `markPaid` throws when no order matched, so a payment for an unknown order is retried and dead-lettered instead of being acknowledged with nothing paid.

`src/adapters/outbound/postgres/orders.ts`:

```ts
import type { Pool, PoolClient } from "pg";
import type {
  OrdersUnitOfWork,
  Transactions,
} from "../../../application/orders/ports.js";
import { enqueue } from "./messaging.js";

export function bindOrdersUnitOfWork(
  client: Pick<PoolClient, "query">,
): OrdersUnitOfWork {
  return {
    async saveOrder(order) {
      await client.query(
        "INSERT INTO orders (id, item, quantity) VALUES ($1, $2, $3)",
        [order.id, order.item, order.quantity],
      );
    },
    async markPaid(orderId) {
      const result = await client.query(
        "UPDATE orders SET paid = true WHERE id = $1",
        [orderId],
      );
      // Throwing rolls back the inbox claim, so the message is retried and then dead-lettered
      // instead of being acknowledged with nothing paid.
      if (result.rowCount !== 1)
        throw new Error(`No order ${orderId} to mark paid`);
    },
    publish: (event) => enqueue(client, event),
  };
}

export function postgresTransactions(
  pool: Pick<Pool, "connect">,
): Transactions<OrdersUnitOfWork> {
  return {
    async run(work) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const result = await work(bindOrdersUnitOfWork(client));
        await client.query("COMMIT");
        return result;
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
    },
  };
}
```

## 6. Add the HTTP route (inbound adapter)

The route validates the request with a JSON schema, which also becomes the OpenAPI description, and calls the use case. It receives the use case as a function, so it never imports the database adapter. A rule the domain refuses becomes a 400, not a 500.

`src/adapters/inbound/http/orders.ts`:

```ts
import type { FastifyPluginCallback } from "fastify";
import {
  InvalidOrder,
  MAX_QUANTITY,
  type Order,
} from "../../../domain/order.js";

export function orderRoutes(
  placeOrder: (input: { item: string; quantity: number }) => Promise<Order>,
): FastifyPluginCallback {
  return (routes, _options, done) => {
    routes.post<{ Body: { item: string; quantity: number } }>(
      "/orders",
      {
        schema: {
          body: {
            type: "object",
            required: ["item", "quantity"],
            additionalProperties: false,
            properties: {
              item: { type: "string", pattern: "\\S" },
              quantity: { type: "integer", minimum: 1, maximum: MAX_QUANTITY },
            },
          },
          response: {
            201: {
              type: "object",
              required: ["id"],
              properties: { id: { type: "string" } },
            },
            400: {
              type: "object",
              required: ["message"],
              properties: { message: { type: "string" } },
            },
          },
        },
      },
      async (request, reply) => {
        try {
          const order = await placeOrder(request.body);
          return await reply.code(201).send({ id: order.id });
        } catch (error) {
          if (error instanceof InvalidOrder) {
            return reply.code(400).send({ message: error.message });
          }
          throw error;
        }
      },
    );
    done();
  };
}
```

Register the routes in `src/adapters/inbound/http/routes.ts`, not in `createApp`. `createApp` registers every entry of `featureRoutes` whether or not its use cases are wired. That matters because the quality gate builds the OpenAPI description by calling `createApp` with only a readiness check, and compares it with the base branch: a route registered only when wired would be missing from that check ([ADR-013](https://github.com/fvw-development-center/typescript-service-template/blob/main/docs/decisions/ADR-013-feature-routes-register-in-one-list.md)). `test/unit/routes-always-registered.test.ts` fails if the routes differ between an unwired app and one with every use case wired, and the `routes-only-in-feature-list` guard refuses routes added to the app in `src/startup.ts` or `src/main.ts`.

In `routes.ts`, list the use case, what it does before it is wired, and the routes. Before it is wired a use case must be a function that rejects, so the route answers 500. It must not be `null`, `undefined` or a flag, which the invariance test refuses. Both lists are frozen, so nothing can add a route to them at startup.

```ts
import type { FastifyPluginCallback } from "fastify";
import type { Order } from "../../../domain/order.js";
import { orderRoutes } from "./orders.js";

export interface UseCases {
  placeOrder: (input: { item: string; quantity: number }) => Promise<Order>;
}

export const unwired: Readonly<UseCases> = Object.freeze({
  placeOrder: () => Promise.reject(new Error("placeOrder is not wired")),
});

export const featureRoutes: readonly ((
  useCases: UseCases,
) => FastifyPluginCallback)[] = Object.freeze([
  (useCases) => orderRoutes(useCases.placeOrder),
]);
```

`test/unit/http-app.test.ts` checks the exact list of paths in the OpenAPI description. Add `"/orders"` to it.

## 7. Wire it up (composition root)

`src/startup.ts` creates the database pool, so it connects the use case to the adapter. In `runService`, pass the use cases to `createApp`:

```ts
import { postgresTransactions } from "./adapters/outbound/postgres/orders.js";
import { placeOrder } from "./application/orders/place-order.js";

// in runService:
app = createApp(
  async () => {
    await pool.query("SELECT 1");
    await activeChannel.checkQueue(queueNames(config.identity).primary);
  },
  {
    placeOrder: (input) => placeOrder(postgresTransactions(pool), input),
  },
);
```

`src/main.ts` turns on consuming by passing a `ConsumerConfig` (the handler, and how to build its unit of work from the transaction's client) as the third argument to `runService`:

```ts
import { bindOrdersUnitOfWork } from "./adapters/outbound/postgres/orders.js";
import { paymentConfirmed } from "./application/orders/payment-confirmed.js";

await runService(config, stop.signal, {
  handler: paymentConfirmed,
  bindUnitOfWork: bindOrdersUnitOfWork,
});
```

Then configure the messaging:

- Subscribe to the consumed event with `SERVICE_EVENT_BINDINGS=billing.payment-confirmed`.
- **Make sure something subscribes to `orders.order-placed` before this service publishes one.** Publishing is mandatory: with no queue bound to the type, the event waits in the outbox, usually holding back the events after it, and the service logs `Outbox event <id> is waiting: … no queue is bound to routing key "orders.order-placed" …` while it retries. It is sent once a queue is bound. See [Messaging](DESIGN.md#messaging) and [Try it locally](#try-it-locally) below.

## 8. Test it

Write both kinds of tests. Tests are TypeScript too: `pnpm run typecheck` checks them through `tsconfig.test.json`, and `pnpm run lint` holds them to the same strict rules as `src/`. They import source and other test files with the `.ts` extension. The quality gate needs the container tests to cover the adapters, and mutation testing runs only the unit tests, so every file you add, adapters included, needs unit tests too.

**Unit tests** go in `test/unit/` and never start containers. Test the rules directly:

`test/unit/order.test.ts`:

```ts
import { expect, test } from "vitest";
import {
  InvalidOrder,
  MAX_QUANTITY,
  newOrder,
} from "../../src/domain/order.ts";

test("an order needs an item and a whole quantity within range", () => {
  expect(newOrder("o-1", "book", 2)).toEqual({
    id: "o-1",
    item: "book",
    quantity: 2,
  });
  expect(newOrder("o-1", "book", MAX_QUANTITY).quantity).toBe(MAX_QUANTITY);
  expect(() => newOrder("o-1", " ", 1)).toThrow(InvalidOrder);
  expect(() => newOrder("o-1", "book", 0)).toThrow(InvalidOrder);
  expect(() => newOrder("o-1", "book", 1.5)).toThrow(InvalidOrder);
  expect(() => newOrder("o-1", "book", MAX_QUANTITY + 1)).toThrow(InvalidOrder);
});
```

Test the use case with a fake transaction that commits only when the work succeeds:

`test/unit/place-order.test.ts`:

```ts
import { fromBinary } from "@bufbuild/protobuf";
import { assert, expect, test } from "vitest";
import type { EventMessage } from "../../src/application/messaging/contract.ts";
import { placeOrder } from "../../src/application/orders/place-order.ts";
import type {
  OrdersUnitOfWork,
  Transactions,
} from "../../src/application/orders/ports.ts";
import { OrderPlacedSchema } from "../../src/contracts/generated/orders/v1/orders_pb.ts";
import type { Order } from "../../src/domain/order.ts";

// What a transaction wrote.
interface Written {
  orders: Order[];
  events: EventMessage[];
}

function fakeTransactions(): Transactions<OrdersUnitOfWork> & {
  committed: Written;
} {
  const committed: Written = { orders: [], events: [] };
  return {
    committed,
    async run(work) {
      const pending: Written = { orders: [], events: [] };
      const result = await work({
        saveOrder: async (order) => {
          pending.orders.push(order);
        },
        markPaid: async () => undefined,
        publish: async (event) => {
          pending.events.push(event);
        },
      });
      committed.orders.push(...pending.orders);
      committed.events.push(...pending.events);
      return result;
    },
  };
}

test("placing an order saves it and publishes OrderPlaced in the same transaction", async () => {
  const transactions = fakeTransactions();
  const order = await placeOrder(transactions, { item: "book", quantity: 2 });
  expect(transactions.committed.orders).toEqual([order]);
  expect(transactions.committed.events).toHaveLength(1);
  const [event] = transactions.committed.events;
  assert(event !== undefined);
  expect(event.type).toBe("orders.order-placed");
  expect(fromBinary(OrderPlacedSchema, event.payload)).toMatchObject({
    orderId: order.id,
    item: "book",
    quantity: 2,
  });
});

test("an invalid order saves and publishes nothing", async () => {
  const transactions = fakeTransactions();
  await expect(
    placeOrder(transactions, { item: "book", quantity: 0 }),
  ).rejects.toThrow("Quantity");
  expect(transactions.committed).toEqual({ orders: [], events: [] });
});
```

`test/unit/payment-confirmed.test.ts`:

```ts
import { create, toBinary } from "@bufbuild/protobuf";
import { expect, test } from "vitest";
import { paymentConfirmed } from "../../src/application/orders/payment-confirmed.ts";
import type { OrdersUnitOfWork } from "../../src/application/orders/ports.ts";
import { PaymentConfirmedSchema } from "../../src/contracts/generated/billing/v1/payments_pb.ts";

const payload = Buffer.from(
  toBinary(
    PaymentConfirmedSchema,
    create(PaymentConfirmedSchema, { orderId: "o-1" }),
  ),
);

// The handler only marks orders paid: saving or publishing fails the test.
function unitOfWork(paid: string[] = []): OrdersUnitOfWork {
  return {
    saveOrder: () => Promise.reject(new Error("saveOrder is not expected")),
    markPaid: async (id) => {
      paid.push(id);
    },
    publish: () => Promise.reject(new Error("publish is not expected")),
  };
}

test("a confirmed payment marks the order paid", async () => {
  const paid: string[] = [];
  await paymentConfirmed.handle(
    { id: "m-1", type: "billing.payment-confirmed", payload },
    unitOfWork(paid),
  );
  expect(paid).toEqual(["o-1"]);
});

test("another event type fails, so it is retried and then dead-lettered", async () => {
  const paid: string[] = [];
  await expect(
    paymentConfirmed.handle(
      { id: "m-1", type: "billing.refunded", payload },
      unitOfWork(paid),
    ),
  ).rejects.toThrow("Unexpected event type");
  expect(paid).toEqual([]);
});
```

Test the route with a fake use case, through `app.inject` (no server or network):

`test/unit/order-routes.test.ts`:

```ts
import { expect, test } from "vitest";
import { createApp } from "../../src/app.ts";
import { InvalidOrder } from "../../src/domain/order.ts";

const ready = async () => undefined;

test("POST /orders validates the body and returns the new order's id", async () => {
  const placed: { item: string; quantity: number }[] = [];
  const app = createApp(ready, {
    placeOrder: async (input) => {
      placed.push(input);
      return { id: "o-1", ...input };
    },
  });
  const post = (payload: object) =>
    app.inject({ method: "POST", url: "/orders", payload });
  const created = await post({ item: "book", quantity: 2 });
  expect(created.statusCode).toBe(201);
  expect(created.json()).toEqual({ id: "o-1" });
  for (const invalid of [
    { item: "book", quantity: 0 },
    { item: "book", quantity: 2147483648 },
    { item: " ", quantity: 1 },
    { item: "book" },
  ]) {
    expect((await post(invalid)).statusCode).toBe(400);
  }
  expect(placed).toEqual([{ item: "book", quantity: 2 }]);
  await app.close();
});

test("a rule the domain refuses answers 400 with its message", async () => {
  const app = createApp(ready, {
    placeOrder: async () => {
      throw new InvalidOrder("Not today");
    },
  });
  const response = await app.inject({
    method: "POST",
    url: "/orders",
    payload: { item: "book", quantity: 1 },
  });
  expect(response.statusCode).toBe(400);
  expect(response.json()).toEqual({ message: "Not today" });
  await app.close();
});

test("the route is in the OpenAPI description even when nothing is wired", async () => {
  const app = createApp(ready);
  await app.ready();
  expect(app.swagger().paths?.["/orders"]?.post).toBeDefined();
  const response = await app.inject({
    method: "POST",
    url: "/orders",
    payload: { item: "book", quantity: 1 },
  });
  expect(response.statusCode).toBe(500);
  await app.close();
});
```

**A fake that imitates PostgreSQL needs a contract.** To unit-test the adapter, a fake pg client records the statements it receives. The SQL it expects must not be written inline: the `fake-contracts-verified` guard requires it to come from a module in `test/contracts/`, which a container test checks against the real database:

`test/contracts/orders.ts`:

```ts
// The SQL the orders adapter sends. test/unit/orders-adapter.test.ts expects the adapter to send
// exactly these statements to its fake client; test/orders.test.ts prepares each one against the
// real, migrated schema. Change a statement here and in the adapter together.
export const ordersSql = {
  saveOrder: "INSERT INTO orders (id, item, quantity) VALUES ($1, $2, $3)",
  markPaid: "UPDATE orders SET paid = true WHERE id = $1",
};
```

`test/unit/orders-adapter.test.ts`:

```ts
import type { Pool, PoolClient } from "pg";
import { expect, test, vi } from "vitest";
import {
  bindOrdersUnitOfWork,
  postgresTransactions,
} from "../../src/adapters/outbound/postgres/orders.ts";
import { ordersSql } from "../contracts/orders.ts";
import { sql } from "../contracts/postgres.ts";

// A fake pg client that records each statement and answers with rowCount.
function database(rowCount = 1) {
  const log: unknown[][] = [];
  // The adapter only queries, releases and connects, so the fakes implement
  // just that and are cast to the full pg types.
  const client = {
    query: vi.fn(async (text: string, params?: unknown[]) => {
      log.push(params === undefined ? [text] : [text, params]);
      return { rows: [], rowCount };
    }),
    release: vi.fn(() => {
      log.push(["release"]);
    }),
  } as unknown as PoolClient;
  const pool = { connect: vi.fn(async () => client) } as unknown as Pool;
  return { log, client, pool };
}

test("saving, paying and publishing send the contract's statements", async () => {
  const { log, client } = database();
  const unitOfWork = bindOrdersUnitOfWork(client);
  const payload = Buffer.from("event bytes");
  await unitOfWork.saveOrder({ id: "o-1", item: "book", quantity: 2 });
  await unitOfWork.markPaid("o-1");
  await unitOfWork.publish({ id: "m-1", type: "orders.order-placed", payload });
  expect(log).toEqual([
    [ordersSql.saveOrder, ["o-1", "book", 2]],
    [ordersSql.markPaid, ["o-1"]],
    [sql.enqueue, ["m-1", "orders.order-placed", payload]],
  ]);
});

test("paying an order that does not exist fails", async () => {
  const { client } = database(0);
  await expect(bindOrdersUnitOfWork(client).markPaid("o-9")).rejects.toThrow(
    "No order o-9 to mark paid",
  );
});

test("a transaction commits work that succeeds and rolls back work that fails", async () => {
  const committed = database();
  await expect(
    postgresTransactions(committed.pool).run(async () => "done"),
  ).resolves.toBe("done");
  expect(committed.log).toEqual([["BEGIN"], ["COMMIT"], ["release"]]);

  const rolledBack = database();
  await expect(
    postgresTransactions(rolledBack.pool).run(async () => {
      throw new Error("work failed");
    }),
  ).rejects.toThrow("work failed");
  expect(rolledBack.log).toEqual([["BEGIN"], ["ROLLBACK"], ["release"]]);
});
```

**A container test** goes directly in `test/`. It starts a real PostgreSQL, runs the migrations, prepares each statement of the contract against the real schema, and goes through the real route, use case and adapter, including a rollback, a payment, and a payment for an unknown order:

`test/orders.test.ts`:

```ts
import { fileURLToPath } from "node:url";
import { PostgreSqlContainer } from "@testcontainers/postgresql";
import { create, toBinary } from "@bufbuild/protobuf";
import { runner } from "node-pg-migrate";
import pg from "pg";
import { expect, test } from "vitest";
import { createApp } from "../src/app.ts";
import {
  bindOrdersUnitOfWork,
  postgresTransactions,
} from "../src/adapters/outbound/postgres/orders.ts";
import { inInboxTransaction } from "../src/adapters/outbound/postgres/messaging.ts";
import { placeOrder } from "../src/application/orders/place-order.ts";
import { paymentConfirmed } from "../src/application/orders/payment-confirmed.ts";
import { PaymentConfirmedSchema } from "../src/contracts/generated/billing/v1/payments_pb.ts";
import type { EventMessage } from "../src/application/messaging/contract.ts";
import { ordersSql } from "./contracts/orders.ts";

test("an order placed over HTTP is stored with its event, and a payment marks it paid", async () => {
  const postgres = await new PostgreSqlContainer(
    "postgres:17.2-alpine",
  ).start();
  const pool = new pg.Pool({ connectionString: postgres.getConnectionUri() });
  try {
    await runner({
      databaseUrl: postgres.getConnectionUri(),
      dir: fileURLToPath(new URL("../migrations", import.meta.url)),
      direction: "up",
      migrationsTable: "service_migrations",
      log: () => undefined,
    });
    // The fakes in test/unit/ expect exactly these statements; prepare each against the real schema.
    expect(Object.keys(ordersSql)).toEqual(["saveOrder", "markPaid"]);
    for (const [name, text] of Object.entries(ordersSql)) {
      await pool.query(`PREPARE orders_${name} AS ${text}`);
    }
    const transactions = postgresTransactions(pool);
    const app = createApp(async () => undefined, {
      placeOrder: (input) => placeOrder(transactions, input),
    });
    const response = await app.inject({
      method: "POST",
      url: "/orders",
      payload: { item: "book", quantity: 2 },
    });
    await app.close();
    expect(response.statusCode).toBe(201);
    const { id } = response.json<{ id: string }>();
    const orders = await pool.query(
      "SELECT item, quantity, paid FROM orders WHERE id = $1",
      [id],
    );
    expect(orders.rows).toEqual([{ item: "book", quantity: 2, paid: false }]);
    const outbox = await pool.query("SELECT event_type FROM message_outbox");
    expect(outbox.rows).toEqual([{ event_type: "orders.order-placed" }]);

    await expect(
      transactions.run(async (unitOfWork) => {
        await unitOfWork.saveOrder({
          id: "rolled-back",
          item: "pen",
          quantity: 1,
        });
        throw new Error("fail after saving");
      }),
    ).rejects.toThrow("fail after saving");
    const rolledBack = await pool.query(
      "SELECT id FROM orders WHERE id = 'rolled-back'",
    );
    expect(rolledBack.rows).toEqual([]);

    const event: EventMessage = {
      id: "payment-1",
      type: "billing.payment-confirmed",
      payload: Buffer.from(
        toBinary(
          PaymentConfirmedSchema,
          create(PaymentConfirmedSchema, { orderId: id }),
        ),
      ),
    };
    await inInboxTransaction(pool, event, (client, message) =>
      paymentConfirmed.handle(message, bindOrdersUnitOfWork(client)),
    );
    const paid = await pool.query("SELECT paid FROM orders WHERE id = $1", [
      id,
    ]);
    expect(paid.rows).toEqual([{ paid: true }]);

    // A payment for an unknown order fails, so its inbox claim rolls back and it can be retried.
    const unknown: EventMessage = {
      ...event,
      id: "payment-2",
      payload: Buffer.from(
        toBinary(
          PaymentConfirmedSchema,
          create(PaymentConfirmedSchema, { orderId: "missing" }),
        ),
      ),
    };
    await expect(
      inInboxTransaction(pool, unknown, (client, message) =>
        paymentConfirmed.handle(message, bindOrdersUnitOfWork(client)),
      ),
    ).rejects.toThrow("Message handler failed");
    const claims = await pool.query(
      "SELECT id FROM message_inbox WHERE id = 'payment-2'",
    );
    expect(claims.rows).toEqual([]);
  } finally {
    await pool.end();
    await postgres.stop();
  }
});
```

The `contract-mutation` check then changes each value in `test/contracts/orders.ts` and requires this container test to fail for every change, so a contract it imports but does not really check is caught. Run it locally with `pnpm run test:contract-mutation`.

## 9. Check it

```sh
pnpm run typecheck
pnpm run lint
pnpm exec prettier --write .            # pnpm run format only checks
pnpm test                               # unit and container tests (needs Docker)
pnpm run test:contract-mutation         # needs Docker
python3 guards/run.py                   # guards, their checks, then the tests
```

The pre-commit hook and the pull request then run the full quality gate. The most common refusals while adding a feature:

- **A layer imports the wrong way** (`architecture-boundaries`): domain or application code imports an adapter, `pg`, `fastify` or `amqplib`, or an inbound adapter imports an outbound one. Pass the dependency in through a port or a function instead.
- **A file in the wrong place** (`layout`): the allowed folders are in `guards/config.json`.
- **Adapters not covered by container tests:** every file in `src/adapters/` must run in a container test, not only in unit tests.
- **Inline SQL in a fake** (`fake-contracts-verified`): move it to `test/contracts/` and check it in a container test.
- **A contract value no container test really checks** (`contract-mutation`): add the assertion that fails when the value is wrong.
- **A breaking contract change:** a removed or renumbered Protobuf field, or an incompatible HTTP schema change. Add a new version instead.

## Try it locally

Start PostgreSQL and RabbitMQ and set the environment as in [Run it locally](DESIGN.md#run-it-locally), and also subscribe to the billing event:

```sh
export SERVICE_EVENT_BINDINGS=billing.payment-confirmed
pnpm run build
pnpm start
```

No other service subscribes to `orders.order-placed` on your machine, so bind a throwaway queue to it once the service has started (it creates the `service.events` exchange):

```sh
curl -sf -u guest:guest -X PUT -H 'content-type: application/json' -d '{"durable":true}' \
  http://127.0.0.1:15672/api/queues/%2F/local-orders-sink
curl -sf -u guest:guest -X POST -H 'content-type: application/json' -d '{"routing_key":"orders.order-placed"}' \
  http://127.0.0.1:15672/api/bindings/%2F/e/service.events/q/local-orders-sink
```

Then place an order:

```sh
curl -s -H 'content-type: application/json' -d '{"item":"book","quantity":2}' http://127.0.0.1:8080/orders
```

It answers `{"id":"…"}` with status 201, and the event appears in `local-orders-sink` (`docker exec local-rabbitmq rabbitmqctl list_queues name messages`). If you placed an order before binding the queue, the service logged that the event is waiting, and retries it at most 30 s apart, so it is sent soon after the binding.
