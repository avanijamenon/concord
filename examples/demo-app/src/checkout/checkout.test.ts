// Known flaky: the fake charge resolves on a random timer, racing the test timeout.
import { test } from "node:test";
import assert from "node:assert/strict";
import { confirmPayment } from "./checkout.ts";

test("checkout confirms payment", { timeout: 50 }, async () => {
  const order = { id: "o1", customerId: "c1", items: [], total: 10, createdAt: "" };
  const charge = () => new Promise<boolean>((r) => setTimeout(() => r(true), Math.random() * 80));
  assert.equal(await confirmPayment(order, charge), "paid");
});
