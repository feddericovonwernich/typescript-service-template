import { expect, test } from "vitest";
import {
  queueNames,
  validateEvent,
  type EventMessage,
} from "../../src/application/messaging/contract.ts";

const event = (id: string, type: string): EventMessage => ({
  id,
  type,
  payload: Buffer.from("p"),
});
const shortString = "Message ID and type must be nonempty AMQP short strings";

test("accepts IDs and types up to 255 UTF-8 bytes", () => {
  expect(() => {
    validateEvent(event("a".repeat(255), "order.created"));
  }).not.toThrow();
  expect(() => {
    validateEvent(event("id", `${"é".repeat(127)}a`));
  }).not.toThrow();
});

test("rejects IDs and types that are not AMQP short strings", () => {
  const invalid: [id: string, type: string][] = [
    ["", "order.created"],
    ["id", ""],
    ["a\0b", "order.created"],
    ["id", "order\0created"],
    ["a".repeat(256), "order.created"],
    ["id", "é".repeat(128)],
  ];
  for (const [id, type] of invalid) {
    expect(() => {
      validateEvent(event(id, type));
    }).toThrow(shortString);
  }
});

test("rejects wildcard event types", () => {
  for (const type of ["order.*", "order.#", "*", "#.created"]) {
    expect(() => {
      validateEvent(event("id", type));
    }).toThrow("Event type must be a concrete topic");
  }
});

test("derives the three queue names from the service identity", () => {
  expect(queueNames("orders-api")).toEqual({
    primary: "service.orders-api.messages",
    retry: "service.orders-api.messages.retry",
    dead: "service.orders-api.messages.dead",
  });
  expect(queueNames("a".repeat(214)).primary).toBe(
    `service.${"a".repeat(214)}.messages`,
  );
  expect(queueNames("a1-b2-c3").dead).toBe("service.a1-b2-c3.messages.dead");
});

test("rejects identities outside the generator contract", () => {
  for (const identity of [
    "",
    "a".repeat(215),
    "Orders",
    "-orders",
    "orders-",
    "orders--api",
    "orders_api",
    "orders api",
    "orders\n",
    "../orders",
  ]) {
    expect(() => queueNames(identity)).toThrow("Invalid service identity");
  }
});
