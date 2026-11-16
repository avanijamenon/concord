import { test } from "node:test";
import assert from "node:assert/strict";
import { RulesJudge, type Effort } from "./judge.ts";
import { route } from "./router.ts";

const j = new RulesJudge();
const card = (o: Partial<Effort>): Effort => ({
  kind: "card", id: o.author ?? "x", author: "x", goal: "", areas: [], files: [], contractsUsed: [], contractsChanged: [], status: "building", ...o,
});

test("scenario 1: duplicate of merged work → decision for the newcomer only", async () => {
  const ana = card({ author: "ana", goal: "CSV export of report data", areas: ["src/reports"] });
  const ben = { ...card({ author: "ben", goal: "download report as spreadsheet", areas: ["src/reports"] }), kind: "memory" as const };
  const v = await j.judge(ana, ben, { goalSimilarity: 0.604, sharedFiles: [], sharedAreas: ["src/reports"] });
  assert.equal(v.relationship, "duplicate");
  const r = route(v, ana, ben, true)!;
  assert.deepEqual(r.recipients.map((x) => [x.side, x.tier]), [["a", "decision"]]);
});

test("scenario 2: replacing a contract another effort uses → conflict on both sides", async () => {
  const ben = card({ author: "ben", goal: "move auth to server sessions", contractsChanged: [{ name: "auth:jwt", kind: "replace", to: "server sessions" }] });
  const cara = card({ author: "cara", goal: "mobile profile screen", contractsUsed: ["auth:jwt"] });
  const v = await j.judge(cara, ben, { goalSimilarity: 0.54, sharedFiles: [], sharedAreas: [] });
  assert.equal(v.relationship, "contradicts");
  const r = route(v, cara, ben, true)!;
  assert.equal(r.tier, "conflict");
  assert.deepEqual(r.recipients.map((x) => x.tier), ["conflict", "conflict"]);
});

test("scenario 3: rename of a used field → info to the user's agent only", async () => {
  const dev = card({ author: "dev", contractsChanged: [{ name: "Order.total", kind: "rename", to: "Order.amount" }] });
  const other = card({ author: "ana", contractsUsed: ["Order"] });
  const v = await j.judge(dev, other, { goalSimilarity: 0.5, sharedFiles: [], sharedAreas: ["src/orders"] });
  assert.equal(v.relationship, "depends_on");
  const r = route(v, dev, other, true)!;
  assert.deepEqual(r.recipients.map((x) => [x.side, x.tier]), [["b", "info"]]);
  assert.match(r.recipients[0].message, /Order\.amount/);
});

test("scenario 4: same bug from two ends → newer one decides, older gets heads-up", async () => {
  const a = card({ author: "ana", areas: ["src/checkout"] });
  const b = card({ author: "ben", areas: ["src/checkout"] });
  const v = await j.judge(a, b, { goalSimilarity: 0.668, sharedFiles: [], sharedAreas: ["src/checkout"] });
  assert.equal(v.relationship, "duplicate");
  const r = route(v, a, b, true)!;
  assert.deepEqual(r.recipients.map((x) => [x.side, x.tier]), [["a", "decision"], ["b", "heads_up"]]);
});

test("scenario 5: area drift → heads-up, no human interrupt", async () => {
  const v = await j.judge(card({}), card({}), { goalSimilarity: 0.18, sharedFiles: [], sharedAreas: ["src/billing"] });
  assert.equal(v.relationship, "same_area");
  assert.equal(route(v, card({}), card({}), true)!.tier, "heads_up");
});

test("unrelated work produces no alert", async () => {
  const v = await j.judge(card({}), card({}), { goalSimilarity: 0.02, sharedFiles: [], sharedAreas: [] });
  assert.equal(route(v, card({}), card({}), true), null);
});

test("moderate similarity without shared area is not a duplicate", async () => {
  const v = await j.judge(card({}), card({}), { goalSimilarity: 0.5, sharedFiles: [], sharedAreas: [] });
  assert.equal(v.relationship, "unrelated");
});
