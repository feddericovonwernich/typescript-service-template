# Adding a feature

This guide walks through a small feature, from contract to tests, to show where each piece goes. The example service takes orders:

- `POST /orders` validates an order, stores it, and publishes an `orders.order-placed` event, in one transaction.
- When the billing service publishes `billing.payment-confirmed`, this service marks the order paid.

The code below was built in a freshly generated service, where it passes the typecheck, lint, the guards and the [central quality gate](https://github.com/feddericovonwernich/service-workflows/blob/main/docs/QUALITY-POLICY.md). Replace the names with your own. [The service design](DESIGN.md) explains the terms used here.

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

export class InvalidOrder extends Error {}

export function newOrder(id: string, item: string, quantity: number): Order {
  if (!item.trim()) throw new InvalidOrder("An order needs an item");
  if (!Number.isInteger(quantity) || quantity < 1) {
    throw new InvalidOrder("Quantity must be a positive integer");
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
  saveOrder(order: Order): Promise<void>;
  markPaid(orderId: string): Promise<void>;
  publish(event: EventMessage): Promise<void>;
}

// Runs work in one transaction: everything commits together or nothing does.
export interface Transactions<UnitOfWork> {
  run<T>(work: (unitOfWork: UnitOfWork) => Promise<T>): Promise<T>;
}
```

Placing an order saves it and publishes its event in the same transaction, through the outbox, so the event is sent if and only if the order was stored:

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

The event handler is a `MessageHandler`. The consumer gives it a unit of work bound to the same transaction that records the message in the inbox, so a redelivered message has no effect. A handler that throws sends the message to the retry queue, and finally to the dead-letter queue:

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

The PostgreSQL adapter implements the ports. Publishing goes through `enqueue`, which writes the outbox row in the caller's transaction.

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
      await client.query("UPDATE orders SET paid = true WHERE id = $1", [
        orderId,
      ]);
    },
    publish: (event) => enqueue(client, event),
  };
}

export function postgresTransactions(
  pool: Pool,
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

The route validates the request with a JSON schema (which also becomes the OpenAPI description) and calls the use case. It receives the use case as a function, so it never imports the database adapter.

`src/adapters/inbound/http/orders.ts`:

```ts
import type { FastifyPluginCallback } from "fastify";
import type { Order } from "../../../domain/order.js";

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
              item: { type: "string", minLength: 1 },
              quantity: { type: "integer", minimum: 1 },
            },
          },
          response: {
            201: {
              type: "object",
              required: ["id"],
              properties: { id: { type: "string" } },
            },
          },
        },
      },
      async (request, reply) => {
        const order = await placeOrder(request.body);
        return reply.code(201).send({ id: order.id });
      },
    );
    done();
  };
}
```

`createApp` in `src/app.ts` serves only the health routes. Let it take feature routes too:

```ts
import Fastify, { type FastifyPluginCallback } from "fastify";

export function createApp(
  checkReadiness: () => Promise<void>,
  features: FastifyPluginCallback[] = [],
) {
  // ... unchanged ...
  for (const feature of features) void app.register(feature);
  return app;
}
```

## 7. Wire it up (composition root)

`src/startup.ts` creates the database pool, so it connects the route to the use case and the adapter. In `runService`, pass the route to `createApp`:

```ts
import { orderRoutes } from "./adapters/inbound/http/orders.js";
import { postgresTransactions } from "./adapters/outbound/postgres/orders.js";
import { placeOrder } from "./application/orders/place-order.js";

// in runService:
app = createApp(async () => {
  await pool.query("SELECT 1");
  await activeChannel.checkQueue(queueNames(config.identity).primary);
}, [orderRoutes((input) => placeOrder(postgresTransactions(pool), input))]);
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
- **Make sure something subscribes to `orders.order-placed` before this service publishes one.** Publishing is mandatory: with no queue bound to the type, the service stops with `Service failed: Error` and the event waits in the outbox. See [Messaging](DESIGN.md#messaging).

## 8. Test it

Write both kinds of tests. The quality gate needs the container tests to cover the adapters, and mutation testing runs only the unit tests, so the business code needs unit tests too.

**Unit tests** go in `test/unit/` and never start containers. Test the rules directly:

`test/unit/order.test.mjs`:

```js
import { expect, test } from "vitest";
import { InvalidOrder, newOrder } from "../../src/domain/order.ts";

test("an order needs an item and a positive whole quantity", () => {
  expect(newOrder("o-1", "book", 2)).toEqual({
    id: "o-1",
    item: "book",
    quantity: 2,
  });
  expect(() => newOrder("o-1", " ", 1)).toThrow(InvalidOrder);
  expect(() => newOrder("o-1", "book", 0)).toThrow(InvalidOrder);
  expect(() => newOrder("o-1", "book", 1.5)).toThrow(InvalidOrder);
});
```

Test the use case with a fake transaction that commits only when the work succeeds:

`test/unit/place-order.test.mjs`:

```js
import { fromBinary } from "@bufbuild/protobuf";
import { expect, test } from "vitest";
import { OrderPlacedSchema } from "../../src/contracts/generated/orders/v1/orders_pb.ts";
import { placeOrder } from "../../src/application/orders/place-order.ts";

function fakeTransactions() {
  const committed = { orders: [], events: [] };
  return {
    committed,
    async run(work) {
      const pending = { orders: [], events: [] };
      const result = await work({
        saveOrder: async (order) => void pending.orders.push(order),
        markPaid: async () => undefined,
        publish: async (event) => void pending.events.push(event),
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
  const [event] = transactions.committed.events;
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

`test/unit/payment-confirmed.test.mjs`:

```js
import { create, toBinary } from "@bufbuild/protobuf";
import { expect, test } from "vitest";
import { PaymentConfirmedSchema } from "../../src/contracts/generated/billing/v1/payments_pb.ts";
import { paymentConfirmed } from "../../src/application/orders/payment-confirmed.ts";

const payload = Buffer.from(
  toBinary(
    PaymentConfirmedSchema,
    create(PaymentConfirmedSchema, { orderId: "o-1" }),
  ),
);

test("a confirmed payment marks the order paid", async () => {
  const paid = [];
  await paymentConfirmed.handle(
    { id: "m-1", type: "billing.payment-confirmed", payload },
    { markPaid: async (id) => void paid.push(id) },
  );
  expect(paid).toEqual(["o-1"]);
});

test("another event type fails, so it is retried and then dead-lettered", async () => {
  await expect(
    paymentConfirmed.handle(
      { id: "m-1", type: "billing.refunded", payload },
      { markPaid: async () => undefined },
    ),
  ).rejects.toThrow("Unexpected event type");
});
```

Test the route with a fake use case, through `app.inject` (no server or network):

`test/unit/order-routes.test.mjs`:

```js
import { expect, test } from "vitest";
import { createApp } from "../../src/app.ts";
import { orderRoutes } from "../../src/adapters/inbound/http/orders.ts";

test("POST /orders validates the body and returns the new order's id", async () => {
  const placed = [];
  const app = createApp(
    async () => undefined,
    [
      orderRoutes(async (input) => {
        placed.push(input);
        return { id: "o-1", ...input };
      }),
    ],
  );
  const created = await app.inject({
    method: "POST",
    url: "/orders",
    payload: { item: "book", quantity: 2 },
  });
  expect(created.statusCode).toBe(201);
  expect(created.json()).toEqual({ id: "o-1" });
  const invalid = await app.inject({
    method: "POST",
    url: "/orders",
    payload: { item: "book", quantity: 0 },
  });
  expect(invalid.statusCode).toBe(400);
  expect(placed).toEqual([{ item: "book", quantity: 2 }]);
  await app.close();
});
```

These fakes stand in for the use case, not for PostgreSQL, so they contain no SQL. A fake that does imitate PostgreSQL or the RabbitMQ management API must take its SQL and answers from `test/contracts/`, and a container test must check those against the real service. The `fake-contracts-verified` guard refuses it otherwise ([the guard history](../guards/HISTORY.md) explains how).

**A container test** goes directly in `test/`. It starts a real PostgreSQL, runs the migrations, and goes through the real route, use case and adapter, including the rollback and the event handler:

`test/orders.test.mjs`:

```js
import { fileURLToPath } from "node:url";
import { PostgreSqlContainer } from "@testcontainers/postgresql";
import { create, toBinary } from "@bufbuild/protobuf";
import { runner } from "node-pg-migrate";
import pg from "pg";
import { expect, test } from "vitest";
import { createApp } from "../src/app.ts";
import { orderRoutes } from "../src/adapters/inbound/http/orders.ts";
import {
  bindOrdersUnitOfWork,
  postgresTransactions,
} from "../src/adapters/outbound/postgres/orders.ts";
import { inInboxTransaction } from "../src/adapters/outbound/postgres/messaging.ts";
import { placeOrder } from "../src/application/orders/place-order.ts";
import { paymentConfirmed } from "../src/application/orders/payment-confirmed.ts";
import { PaymentConfirmedSchema } from "../src/contracts/generated/billing/v1/payments_pb.ts";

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
    const transactions = postgresTransactions(pool);
    const app = createApp(
      async () => undefined,
      [orderRoutes((input) => placeOrder(transactions, input))],
    );
    const response = await app.inject({
      method: "POST",
      url: "/orders",
      payload: { item: "book", quantity: 2 },
    });
    await app.close();
    expect(response.statusCode).toBe(201);
    const { id } = response.json();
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

    const event = {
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
  } finally {
    await pool.end();
    await postgres.stop();
  }
});
```

## 9. Check it

```sh
pnpm run typecheck
pnpm test                 # unit and container tests (needs Docker)
python3 guards/run.py     # guards, their checks, then the tests
```

The pre-commit hook and the pull request then run the full quality gate. The most common refusals while adding a feature:

- **A layer imports the wrong way** (`architecture-boundaries`): domain or application code imports an adapter, `pg`, `fastify` or `amqplib`, or an inbound adapter imports an outbound one. Pass the dependency in through a port or a function instead.
- **A file in the wrong place** (`layout`): the allowed folders are in `guards/config.json`.
- **Adapters not covered by container tests:** every file in `src/adapters/` must run in a container test, not only in unit tests.
- **Inline SQL in a fake** (`fake-contracts-verified`): move it to `test/contracts/` and check it in a container test.
- **A breaking contract change:** a removed or renumbered Protobuf field, or an incompatible HTTP schema change. Add a new version instead.
