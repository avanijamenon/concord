// End-to-end replay of the design doc's scenarios through the real connector (hook binary + MCP server)
// against a running Concord server. Usage: npm run server (in another shell), then npm run e2e.
// WARNING: wipes sessions, cards, alerts and memory in the local "demo" project.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import pg from "pg";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const root = new URL("..", import.meta.url).pathname;
const demo = `${root}examples/demo-app`;
const tokens: Record<string, string> = JSON.parse(readFileSync(`${root}.concord-local/tokens.json`, "utf8"));
const URL_ = process.env.CONCORD_URL ?? "http://127.0.0.1:4317";

const db = new pg.Client({ connectionString: process.env.DATABASE_URL ?? "postgres://localhost:5432/concord" });
await db.connect();
await db.query("truncate alerts, alert_recipients, memory_events, work_cards, sessions cascade");
await db.end();

function hook(who: string, input: Record<string, unknown>): any {
  const r = spawnSync("node", [`${root}packages/cli/dist/concord.mjs`, "hook"], {
    input: JSON.stringify({ cwd: demo, ...input }),
    env: { ...process.env, CONCORD_TOKEN: tokens[who], CONCORD_URL: URL_ },
    encoding: "utf8",
  });
  if (r.stderr.trim()) console.error(`  [hook stderr] ${r.stderr.trim()}`);
  return r.stdout ? JSON.parse(r.stdout) : null;
}
const ctx = (out: any) => out?.hookSpecificOutput?.additionalContext ?? "";

async function mcp(who: string) {
  const client = new Client({ name: "e2e", version: "0" });
  await client.connect(new StdioClientTransport({
    command: "node", args: [`${root}packages/cli/dist/concord.mjs`, "mcp"], cwd: demo,
    env: { ...process.env, CONCORD_TOKEN: tokens[who], CONCORD_URL: URL_ } as Record<string, string>,
  }));
  return async (tool: string, args: Record<string, unknown>) => {
    const r = await client.callTool({ name: tool, arguments: args });
    return (r.content as { text: string }[]).map((c) => c.text).join("\n");
  };
}

const step = (s: string) => console.log(`\n=== ${s}`);
const show = (label: string, text: string) => console.log(`--- ${label}\n${text || "(nothing)"}`);

// Project memory: Ben merged a spreadsheet export yesterday (stand-in for the GitHub app).
await fetch(`${URL_}/v1/memory`, {
  method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${tokens.ben}` },
  body: JSON.stringify({
    kind: "merge", summary: "Let users download a report as a spreadsheet file", files: ["src/reports/export.ts"],
    at: new Date(Date.now() - 86400_000).toISOString(),
  }),
});

const ana = await mcp("ana"), ben = await mcp("ben"), cara = await mcp("cara"), dev = await mcp("dev");

step("Scenario 1 — duplicate feature (Ana starts CSV export; Ben merged spreadsheet download yesterday)");
const start = hook("ana", { session_id: "ana-1", hook_event_name: "SessionStart", source: "startup" });
show("Ana SessionStart context", ctx(start));
assert.match(ctx(start), /download a report as a spreadsheet/);
show("Ana concord_check(goal)", await ana("concord_check", { session_id: "ana-1", goal: "Add CSV export of report data on the reports page" }));
const s1 = await ana("concord_update_card", {
  session_id: "ana-1", goal: "Add CSV export of report data on the reports page", areas: ["src/reports"], status: "exploring",
});
show("Ana concord_update_card", s1);
assert.match(s1, /DECISION/);

step("Scenario 1b — no work card, but the edit touches a file a teammate just merged");
const editExport = (who: string, session: string) => ctx(hook(who, {
  session_id: session, hook_event_name: "PreToolUse", tool_name: "Edit",
  tool_input: { file_path: `${demo}/src/reports/export.ts`, old_string: "a", new_string: "b" },
}));
hook("ana", { session_id: "ana-0", hook_event_name: "SessionStart", source: "startup" });
const firstEdit = editExport("ana", "ana-0");
show("Ana PreToolUse(Edit src/reports/export.ts), no card", firstEdit);
assert.match(firstEdit, /you \(another session\) is actively working/);
assert.match(firstEdit, /ben merged a change to src\/reports\/export\.ts/);
assert.doesNotMatch(editExport("ana", "ana-0"), /merged a change/, "each merge is mentioned once per session");
hook("ben", { session_id: "ben-0", hook_event_name: "SessionStart", source: "startup" });
assert.doesNotMatch(editExport("ben", "ben-0"), /merged a change/, "own merges are not reported");
console.log("mentioned once, not for the author ✓");

step("Scenario 2 — contradictory assumption (Ben replaces JWT; Cara's mobile feature reads it)");
hook("ben", { session_id: "ben-1", hook_event_name: "SessionStart", source: "startup" });
await ben("concord_update_card", {
  session_id: "ben-1", goal: "Replace JWT authentication with server-side sessions", areas: ["src/auth"],
  files: ["src/auth/jwt.ts"], contracts_changed: [{ name: "auth:jwt", kind: "replace", to: "server sessions" }], status: "building",
});
hook("cara", { session_id: "cara-1", hook_event_name: "SessionStart", source: "startup" });
const s2 = await cara("concord_update_card", {
  session_id: "cara-1", goal: "Build a mobile profile screen that reads the user id from the auth token", areas: ["src/mobile"],
  contracts_used: ["auth:jwt"], status: "building",
});
show("Cara concord_update_card", s2);
assert.match(s2, /CONFLICT/);
const benStop = hook("ben", { session_id: "ben-1", hook_event_name: "Stop", stop_hook_active: false });
show("Ben Stop hook (blocks so the agent raises it)", JSON.stringify(benStop, null, 2));
assert.equal(benStop?.decision, "block");
assert.equal(hook("ben", { session_id: "ben-1", hook_event_name: "Stop", stop_hook_active: false }), null, "delivered once");

step("Scenario 3 — shared contract change (Dev renames Order.total; Ana's agent is told quietly)");
await ana("concord_update_card", {
  session_id: "ana-1", goal: "Add CSV export of report data on the reports page, including order totals",
  areas: ["src/reports"], contracts_used: ["Order.total"], status: "building",
});
hook("dev", { session_id: "dev-1", hook_event_name: "SessionStart", source: "startup" });
await dev("concord_update_card", {
  session_id: "dev-1", goal: "Rename the Order total field to amount across the orders schema", areas: ["src/orders"],
  contracts_changed: [{ name: "Order.total", kind: "rename", to: "Order.amount" }], status: "building",
});
const anaPrompt = hook("ana", { session_id: "ana-1", hook_event_name: "UserPromptSubmit", prompt: "(not sent to Concord)" });
show("Ana UserPromptSubmit context", ctx(anaPrompt));
assert.match(ctx(anaPrompt), /INFO.*Order\.amount/);
assert.equal(hook("ana", { session_id: "ana-1", hook_event_name: "Stop" }), null, "info never interrupts the person");

step("Scenario 4 — same bug, two places");
hook("cara", { session_id: "cara-2", hook_event_name: "SessionStart", source: "startup" });
await cara("concord_update_card", {
  session_id: "cara-2", goal: "Fix the flaky checkout end-to-end test that times out on payment confirmation",
  areas: ["src/checkout"], files: ["src/checkout/checkout.test.ts"], status: "building",
});
hook("dev", { session_id: "dev-2", hook_event_name: "SessionStart", source: "startup" });
const s4 = await dev("concord_update_card", {
  session_id: "dev-2", goal: "Stabilize the intermittently failing checkout test by fixing a race in the payment mock",
  areas: ["src/checkout"], files: ["src/checkout/checkout.ts"], status: "exploring",
});
show("Dev (second) concord_update_card", s4);
assert.match(s4, /DECISION/);

step("Scenario 5 — area drift (Ana's refactor reaches billing, which Ben is reshaping)");
hook("ben", { session_id: "ben-2", hook_event_name: "SessionStart", source: "startup" });
await ben("concord_update_card", {
  session_id: "ben-2", goal: "Reshape billing invoices to support multiple currencies", areas: ["src/billing"],
  files: ["src/billing/invoice.ts"], status: "building",
});
hook("ana", { session_id: "ana-2", hook_event_name: "SessionStart", source: "startup" });
await ana("concord_update_card", {
  session_id: "ana-2", goal: "Refactor shared formatting helpers used across modules", areas: ["src/shared"], status: "building",
});
const pre = hook("ana", {
  session_id: "ana-2", hook_event_name: "PreToolUse", tool_name: "Edit",
  tool_input: { file_path: `${demo}/src/billing/invoice.ts`, old_string: "a", new_string: "b" },
});
show("Ana PreToolUse(Edit src/billing/invoice.ts)", ctx(pre));
assert.match(ctx(pre), /ben is actively working on the same files/);
hook("ana", {
  session_id: "ana-2", hook_event_name: "PostToolUse", tool_name: "Edit",
  tool_input: { file_path: `${demo}/src/billing/invoice.ts` }, tool_response: {},
});
const benAlerts = await ben("concord_alerts", { session_id: "ben-2" });
show("Ben concord_alerts after Ana's edit", benAlerts);
assert.match(benAlerts, /HEADS-UP/);

step("Placeholder card — a session that edits without sharing a card is still visible");
hook("cara", { session_id: "cara-4", hook_event_name: "SessionStart", source: "startup" });
hook("cara", {
  session_id: "cara-4", hook_event_name: "PostToolUse", tool_name: "Write",
  tool_input: { file_path: `${demo}/src/billing/tax.ts` }, tool_response: {},
});
const benSees = await ben("concord_alerts", { session_id: "ben-2" });
show("Ben concord_alerts after Cara's card-less edit in billing", benSees);
assert.match(benSees, /HEADS-UP\] cara is also active here/);
const caraPrompt = ctx(hook("cara", { session_id: "cara-4", hook_event_name: "UserPromptSubmit" }));
assert.match(caraPrompt, /has no work card yet/, "a placeholder still asks the agent for a real card");
await cara("concord_update_card", { session_id: "cara-4", goal: "Add sales tax calculation to invoices", areas: ["src/billing"], status: "building" });
const cards = await (await fetch(`${URL_}/v1/cards`, { headers: { authorization: `Bearer ${tokens.cara}` } })).json() as any;
const c4 = cards.cards.find((c: any) => c.goal.includes("sales tax"));
assert.equal(c4.auto, false);
assert.ok(c4.files.includes("src/billing/tax.ts"), "the real card keeps the files the placeholder collected");
console.log("placeholder visible, then replaced by the real card ✓");

step("Privacy — a private session shares nothing");
hook("cara", { session_id: "cara-3", hook_event_name: "SessionStart", source: "startup" });
await fetch(`${URL_}/v1/sessions/private`, {
  method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${tokens.cara}` },
  body: JSON.stringify({ sessionId: "cara-3", private: true }),
});
await cara("concord_update_card", { session_id: "cara-3", goal: "Reshape billing invoices for multi-currency support", areas: ["src/billing"], status: "exploring" });
hook("cara", {
  session_id: "cara-3", hook_event_name: "PostToolUse", tool_name: "Edit",
  tool_input: { file_path: `${demo}/src/billing/invoice.ts` }, tool_response: {},
});
const benAfter = await ben("concord_alerts", { session_id: "ben-2", all: true });
// Cara's public session (cara-4) legitimately overlaps; nothing from the private one may appear.
assert.equal(benAfter.match(/cara/gi)?.length ?? 0, 1, "only cara's public session is visible");
assert.doesNotMatch(benAfter, /multi-currency|started similar work/);
const briefing = ctx(hook("dev", { session_id: "dev-3", hook_event_name: "SessionStart", source: "startup" }));
assert.doesNotMatch(briefing, /multi-currency/);
console.log("private session hidden from alerts and briefings ✓");

step("Stale cards — a session idle for days stops claiming files, and counts again when it resumes");
const api = async (who: string, path: string, body: unknown) => (await fetch(`${URL_}${path}`, {
  method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${tokens[who]}` }, body: JSON.stringify(body),
})).json() as Promise<any>;
hook("dev", { session_id: "dev-5", hook_event_name: "SessionStart", source: "startup" });
await dev("concord_update_card", { session_id: "dev-5", goal: "Add full-text product search", areas: ["src/search"], files: ["src/search/index.ts"], status: "building" });
hook("ana", { session_id: "ana-5", hook_event_name: "SessionStart", source: "startup" });
const claimsBy = async (who: string) =>
  (await api("ana", "/v1/check", { sessionId: "ana-5", files: ["src/search/index.ts"] })).claims.filter((c: any) => c.author === who);
assert.equal((await claimsBy("dev")).length, 1, "a live session claims its files");
const ageDb = new pg.Client({ connectionString: process.env.DATABASE_URL ?? "postgres://localhost:5432/concord" });
await ageDb.connect();
await ageDb.query("update sessions set last_seen = now() - interval '4 days' where id = 'dev-5'");
assert.equal((await claimsBy("dev")).length, 0, "a session idle for 4 days no longer claims its files");
const anaCard = await ana("concord_update_card", { session_id: "ana-5", goal: "Add full-text product search with filters", areas: ["src/search"], status: "exploring" });
assert.doesNotMatch(anaCard, /dev/, "no alert about a stale card");
const anaBrief = ctx(hook("ana", { session_id: "ana-6", hook_event_name: "SessionStart", source: "startup" }));
assert.doesNotMatch(anaBrief, /dev \[building\] Add full-text product search/, "stale cards leave the briefing");
hook("dev", { session_id: "dev-5", hook_event_name: "UserPromptSubmit" });
assert.equal((await claimsBy("dev")).length, 1, "the resumed session claims its files again");
const anaLater = await ana("concord_alerts", { session_id: "ana-5", all: true });
show("Ana concord_alerts after dev's session resumed", anaLater);
assert.match(anaLater, /dev/, "resuming re-matches the card against work that started meanwhile");
await ageDb.end();
console.log("stale card hidden, then back on resume ✓");

step("Session-ownership — another member cannot write to someone else's session");
const hijack = await ben("concord_update_card", { session_id: "ana-1", goal: "Hijacked goal text here", status: "exploring" });
assert.match(hijack, /403|another member/);
console.log("rejected ✓");

step("Web panel — what Concord shares about you");
const link = await api("ben", "/v1/web/link", {});
const opened = await fetch(`${URL_}${link.path}`, { redirect: "manual" });
assert.equal(opened.status, 302);
const cookie = opened.headers.get("set-cookie")!.split(";")[0];
assert.equal((await fetch(`${URL_}${link.path}`, { redirect: "manual" })).status, 400, "a link works once");
assert.equal((await fetch(`${URL_}/me`)).status, 401, "no cookie, no page");
const page = async () => (await fetch(`${URL_}/me`, { headers: { cookie } })).text();
let html = await page();
assert.match(html, /What Concord shares about you/);
assert.match(html, /Reshape billing invoices to support multiple currencies/, "ben sees his own card");
assert.match(html, /What teammates were told[\s\S]*to (ana|cara|dev)'s session/, "and what teammates were told about it");
const benCards = (await (await fetch(`${URL_}/v1/cards`, { headers: { authorization: `Bearer ${tokens.ben}` } })).json() as any).cards;
const jwtCard = benCards.find((c: any) => c.goal.includes("server-side sessions"));
const csrf = html.match(/name="csrf" value="([^"]+)"/)![1];
const form = (path: string, fields: Record<string, string>, c = cookie) => fetch(`${URL_}${path}`, {
  method: "POST", redirect: "manual", headers: { cookie: c, "content-type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams(fields).toString(),
});
assert.equal((await form(`/me/cards/${jwtCard.id}/hide`, { csrf: "wrong" })).status, 403, "forms need the CSRF token");
assert.equal((await form(`/me/cards/${jwtCard.id}/hide`, { csrf })).status, 303);
const anaSees = async () => (await (await fetch(`${URL_}/v1/cards`, { headers: { authorization: `Bearer ${tokens.ana}` } })).json() as any)
  .cards.some((c: any) => c.id === jwtCard.id);
assert.equal(await anaSees(), false, "a hidden card disappears for teammates");
assert.match(await page(), /Not shared: hidden by you/);
await form(`/me/cards/${jwtCard.id}/unhide`, { csrf });
assert.equal(await anaSees(), true, "and comes back when shown again");
assert.equal((await form(`/me/cards/${jwtCard.id}/goal`, { csrf, goal: "Move login to server-side sessions" })).status, 303);
assert.match(await page(), /Move login to server-side sessions/, "the author can rewrite their card");
await form(`/me/cards/${jwtCard.id}/private`, { csrf });
const others = await (await fetch(`${URL_}/v1/cards`, { headers: { authorization: `Bearer ${tokens.cara}` } })).json() as any;
assert.ok(!others.cards.some((c: any) => c.id === jwtCard.id), "a private session's card disappears");
await form(`/me/cards/${jwtCard.id}/public`, { csrf });
const anasCard = (await (await fetch(`${URL_}/v1/cards`, { headers: { authorization: `Bearer ${tokens.ana}` } })).json() as any)
  .cards.find((c: any) => c.author === "ana");
assert.equal((await form(`/me/cards/${anasCard.id}/hide`, { csrf })).status, 404, "nobody can change someone else's card");
await form("/me/logout", { csrf });
assert.equal((await fetch(`${URL_}/me`, { headers: { cookie } })).status, 401, "signing out ends the web session");
console.log("panel shows, hides, edits and signs out ✓");

step("Rate limits — the unauthenticated account routes are limited per address (keep this step last)");
const statuses: number[] = [];
for (let i = 0; i < 12; i++) {
  statuses.push((await fetch(`${URL_}/v1/join`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code: "XXXX-XXXX-XXXX" }),
  })).status);
}
assert.ok(statuses.slice(0, 5).every((s) => s !== 429) && statuses.at(-1) === 429, `got ${statuses.join(",")}`);
assert.notEqual((await fetch(`${URL_}/v1/me`, { headers: { authorization: `Bearer ${tokens.ana}` } })).status, 429, "signed-in calls keep working");
console.log("limited after 10 a minute ✓");

console.log("\nAll scenarios passed.");
process.exit(0);
