// End-to-end test of the GitHub App integration against a fake GitHub.
// Runs its own Concord server in-process on :4318 (same database) and uses a throwaway project "gh-test".
//
//   npm run e2e:github
import { createServer, type IncomingMessage } from "node:http";
import { createHmac, createVerify, generateKeyPairSync } from "node:crypto";
import pg from "pg";
import { execFile } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const FAKE = "http://127.0.0.1:4391";
const CONCORD = "http://127.0.0.1:4318";
const WEBHOOK_SECRET = "test-webhook-secret";
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });

Object.assign(process.env, {
  GITHUB_APP_ID: "4242", GITHUB_APP_SLUG: "concord-test", GITHUB_CLIENT_ID: "Iv1.test", GITHUB_CLIENT_SECRET: "client-secret",
  GITHUB_WEBHOOK_SECRET: WEBHOOK_SECRET, GITHUB_PRIVATE_KEY: privateKey.export({ type: "pkcs1", format: "pem" }).toString(),
  GITHUB_API_URL: FAKE, GITHUB_WEB_URL: FAKE, CONCORD_PUBLIC_URL: CONCORD,
  CONCORD_OPEN_RATE_LIMIT: "1000", LOG_LEVEL: process.env.LOG_LEVEL ?? "warn",
});

// ---------- fake GitHub ----------

const concordJson: Record<string, object> = { "acme/shop": { project: "gh-test" }, "acme/other": { project: "someone-else" } };
const prFiles: Record<string, string[]> = {
  "acme/shop#12": ["src/reports/export.ts", "src/reports/routes.ts"],
  "acme/shop#13": ["src/reports/export.ts", "src/reports/routes.ts"],
  "acme/shop#14": ["src/billing/invoice.ts"],
  "acme/other#3": ["src/reports/export.ts"],
};
const userInstallations = [{ id: 111, account: { login: "acme" } }];
const apiCalls: string[] = [];
// Device flow: which GitHub user approves the next device code ("denied" = the user cancels).
let nextDeviceUser = "ben";
const deviceCodes = new Map<string, { user: string; polls: number }>();

function verifyAppJwt(req: IncomingMessage): boolean {
  const [h, p, sig] = (req.headers.authorization ?? "").replace(/^Bearer /, "").split(".");
  if (!sig) return false;
  const ok = createVerify("RSA-SHA256").update(`${h}.${p}`).verify(publicKey, Buffer.from(sig, "base64url"));
  return ok && JSON.parse(Buffer.from(p, "base64url").toString()).iss === "4242";
}

const fake = createServer(async (req, res) => {
  const url = new URL(req.url!, FAKE);
  apiCalls.push(`${req.method} ${url.pathname}`);
  const json = (status: number, body: unknown) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
  const auth = req.headers.authorization;
  let m: RegExpMatchArray | null;

  if (req.method === "POST" && (m = url.pathname.match(/^\/app\/installations\/(\d+)\/access_tokens$/))) {
    return verifyAppJwt(req) ? json(201, { token: `ghs_${m[1]}`, expires_at: new Date(Date.now() + 3600e3).toISOString() }) : json(401, {});
  }
  if (req.method === "POST" && url.pathname === "/login/oauth/access_token") {
    let body = ""; for await (const ch of req) body += ch;
    const b = JSON.parse(body);
    if (b.grant_type === "urn:ietf:params:oauth:grant-type:device_code") {
      const d = deviceCodes.get(b.device_code);
      if (!d || b.client_id !== "Iv1.test") return json(200, { error: "incorrect_device_code" });
      if (d.polls++ === 0) return json(200, { error: "authorization_pending" });
      if (d.user === "denied") return json(200, { error: "access_denied" });
      return json(200, { access_token: `gho_dev_${d.user}` });
    }
    return json(200, b.code === "good" && b.client_secret === "client-secret" ? { access_token: "gho_user" } : { error: "bad_verification_code" });
  }
  if (req.method === "POST" && url.pathname === "/login/device/code") {
    const code = `dc-${deviceCodes.size + 1}`;
    deviceCodes.set(code, { user: nextDeviceUser, polls: 0 });
    return json(200, { device_code: code, user_code: "WDJB-MJHT", verification_uri: `${FAKE}/login/device`, expires_in: 900, interval: 0 });
  }
  if (url.pathname === "/user" && auth?.startsWith("Bearer gho_dev_")) return json(200, { login: auth.slice("Bearer gho_dev_".length) });
  if (url.pathname === "/user") return auth === "Bearer gho_user" ? json(200, { login: "Ana" }) : json(401, {});
  if (url.pathname === "/user/installations") return auth === "Bearer gho_user" ? json(200, { installations: userInstallations }) : json(401, {});
  if ((m = url.pathname.match(/^\/repos\/([^/]+\/[^/]+)\/contents\/\.concord\.json$/))) {
    if (!auth?.startsWith("Bearer ghs_")) return json(401, {});
    const f = concordJson[m[1]];
    return f ? json(200, { content: Buffer.from(JSON.stringify(f)).toString("base64") }) : json(404, {});
  }
  if ((m = url.pathname.match(/^\/repos\/([^/]+\/[^/]+)\/pulls\/(\d+)\/files$/))) {
    if (!auth?.startsWith("Bearer ghs_")) return json(401, {});
    return json(200, (prFiles[`${m[1]}#${m[2]}`] ?? []).map((filename) => ({ filename })));
  }
  json(404, { message: "Not Found" });
});
await new Promise<void>((r) => fake.listen(4391, "127.0.0.1", r));

// ---------- Concord server ----------

const db = new pg.Pool({ connectionString: process.env.DATABASE_URL ?? "postgres://localhost:5432/concord" });
await db.query("delete from projects where name = 'gh-test'");
const { buildApi } = await import("../packages/server/src/api.ts");
const { pool } = await import("../packages/server/src/db/pool.ts");
const app = await buildApi();
await app.listen({ port: 4318, host: "127.0.0.1" });

let failures = 0;
function check(name: string, ok: boolean, detail?: unknown) {
  console.log(`${ok ? "  ok " : "FAIL "} ${name}${ok || detail === undefined ? "" : `\n      ${JSON.stringify(detail)}`}`);
  if (!ok) failures++;
}

async function api(token: string | null, path: string, body?: unknown): Promise<{ status: number; json: any }> {
  const res = await fetch(`${CONCORD}${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body === undefined ? {} : { "content-type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, json: await res.json().catch(() => null) };
}

let delivery = 0;
async function webhook(event: string, payload: unknown, secret = WEBHOOK_SECRET) {
  const body = JSON.stringify(payload);
  const res = await fetch(`${CONCORD}/github/webhook`, {
    method: "POST", body,
    headers: {
      "content-type": "application/json", "x-github-event": event, "x-github-delivery": `d-${++delivery}`,
      "x-hub-signature-256": `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`,
    },
  });
  return { status: res.status, json: await res.json() as any };
}

function merged(repo: string, n: number, opts: { login: string; title: string; body?: string; base?: string; installation?: number }) {
  return {
    action: "closed", installation: { id: opts.installation ?? 111 },
    repository: { id: repo === "acme/shop" ? 9001 : 9002, full_name: repo, name: repo.split("/")[1], default_branch: "main" },
    pull_request: {
      number: n, title: opts.title, body: opts.body ?? null, merged: true, merged_at: new Date().toISOString(),
      html_url: `https://github.com/${repo}/pull/${n}`, user: { login: opts.login }, base: { ref: opts.base ?? "main" },
    },
  };
}

/** Create or join through GitHub sign-in as `user`: start, one pending poll, then the result. */
async function viaGitHub(route: string, body: Record<string, unknown>, user: string) {
  nextDeviceUser = user;
  const start = await api(null, route, body);
  if (!start.json?.verify) return start;
  const pending = await api(null, "/v1/login/poll", { loginId: start.json.verify.loginId });
  if (pending.json?.status !== "pending") return pending;
  return api(null, "/v1/login/poll", { loginId: start.json.verify.loginId });
}

async function linkAttempt(token: string, installationId: number, code = "good") {
  const { json } = await api(token, "/v1/github/connect", {});
  const res = await fetch(json.url, { redirect: "manual" });
  const cookie = res.headers.get("set-cookie")!.split(";")[0];
  const cb = await fetch(`${CONCORD}/github/callback?code=${code}&installation_id=${installationId}&setup_action=install`, { headers: { cookie } });
  return { connectStatus: res.status, location: res.headers.get("location"), cookie, callback: cb.status, text: await cb.text() };
}

try {
  // Accounts: ana creates the project, ben and cara join.
  console.log("verified accounts");
  const created = await viaGitHub("/v1/projects", { name: "gh-test", device: "ana-laptop" }, "Ana");
  check("creating a project signs in with GitHub and uses that username", created.json.projects?.[0]?.handle === "ana"
    && created.json.projects[0].role === "admin", created.json);
  const ana = created.json.projects[0].token;
  check("a taken project name is refused before sign-in", (await api(null, "/v1/projects", { name: "gh-test" })).status === 409);
  const join = async (user: string) => {
    const code = (await api(ana, "/v1/invites", {})).json.code;
    return (await viaGitHub("/v1/join", { code, device: `${user}-laptop` }, user)).json.projects[0].token;
  };
  const ben = await join("ben"), cara = await join("cara");
  check("an unknown invite is refused before sign-in", (await api(null, "/v1/join", { code: "AAAAA-AAAAA" })).status === 404);
  const spare = (await api(ana, "/v1/invites", {})).json.code;
  const lie = await viaGitHub("/v1/join", { code: spare, handle: "cara" }, "mallory");
  check("joining as someone else's username is refused", lie.status === 403 && lie.json.error.includes("mallory"), lie.json);
  const rejoin = await viaGitHub("/v1/join", { code: spare }, "ben");
  check("joining a project you're already in is refused", rejoin.status === 409 && rejoin.json.error.includes("concord login"), rejoin.json);
  const dana = await viaGitHub("/v1/join", { code: spare }, "dana");
  check("a refused sign-in doesn't use up the invite", dana.json.projects?.[0]?.handle === "dana", dana.json);
  check("the invite can't be used twice", (await api(null, "/v1/join", { code: spare })).status === 404);
  const members = (await api(ana, "/v1/members")).json.members;
  check("members who signed in with GitHub are verified", members.length === 4 && members.every((m: any) => m.verified), members);

  console.log("linking");
  check("members can't connect GitHub", (await api(ben, "/v1/github/connect", {})).status === 403);
  const denied = await linkAttempt(ana, 222);
  check("connect page redirects to the app's install page", denied.connectStatus === 302
    && !!denied.location?.startsWith(`${FAKE}/apps/concord-test/installations/new?state=`), denied);
  check("can't claim an installation the GitHub user can't see", denied.callback === 403, denied.text);
  const linked = await linkAttempt(ana, 111);
  check("linking an installation the user can see succeeds", linked.callback === 200 && linked.text.includes("acme"), linked.text);
  const replay = await fetch(`${CONCORD}/github/callback?code=good&installation_id=111`, { headers: { cookie: linked.cookie } });
  check("a link can't be replayed", replay.status === 400);
  check("a bad OAuth code is refused", (await linkAttempt(ana, 111, "bad")).callback === 400);

  console.log("active work");
  await api(ben, "/v1/cards", { sessionId: "gh-ben-1", card: {
    goal: "Let users download the reports table as a spreadsheet file",
    files: ["src/reports/export.ts", "src/reports/routes.ts"], status: "building" } });
  await api(cara, "/v1/cards", { sessionId: "gh-cara-1", card: {
    goal: "Add a CSV export button to the reports page", files: ["src/reports/page.tsx"], status: "building" } });
  const before = (await api(cara, "/v1/alerts", { sessionId: "gh-cara-1", all: true })).json.alerts;
  check("cara is told ben is already doing similar work", before.some((a: any) => a.other.kind === "card" && a.other.author === "ben"), before);

  console.log("webhooks");
  check("bad signature is rejected", (await webhook("pull_request", merged("acme/shop", 12, { login: "Ben", title: "x" }), "wrong")).status === 401);
  check("ping is answered", (await webhook("ping", { zen: "hi" })).status === 200);
  const m12 = await webhook("pull_request", merged("acme/shop", 12, { login: "Ben", title: "Reports: download as spreadsheet" }));
  check("merged PR is recorded and closes the author's card", m12.status === 200 && m12.json.note.includes("closed 1 card"), m12.json);
  const again = await webhook("pull_request", merged("acme/shop", 12, { login: "Ben", title: "Reports: download as spreadsheet" }));
  check("redelivery is idempotent", again.json.note === "already recorded", again.json);

  const { rows: mem } = await db.query(
    `select e.* from memory_events e join projects p on p.id = e.project_id where p.name = 'gh-test' and e.kind = 'merge'`);
  check("one memory event, authored by the lowercased login, with the PR's files and link",
    mem.length === 1 && mem[0].author === "ben" && mem[0].files.length === 2 && mem[0].links[0].endsWith("/pull/12") && !!mem[0].source_card, mem);
  const cards = (await api(ana, "/v1/cards")).json.cards;
  check("ben's card is now merged", cards.find((c: any) => c.sessionId === "gh-ben-1")?.status === "merged");

  const after = (await api(cara, "/v1/alerts", { sessionId: "gh-cara-1", all: true })).json.alerts;
  const memAlert = after.find((a: any) => a.other.kind === "memory" && a.other.author === "ben");
  check("cara is told ben's work has merged", !!memAlert && ["decision", "heads_up"].includes(memAlert.tier), after);
  check("the alert about ben's active card is resolved", !after.some((a: any) => a.other.kind === "card" && a.other.author === "ben"), after);
  const chk = (await api(cara, "/v1/check", { sessionId: "gh-cara-1", files: ["src/reports/routes.ts"] })).json;
  check("editing a file the merge touched mentions it", chk.recentMerges.some((r: any) => r.author === "ben"), chk.recentMerges);

  const other = await webhook("pull_request", merged("acme/other", 3, { login: "ben", title: "Other repo" }));
  check("a repo whose .concord.json names another project is ignored", other.status === 202 && other.json.note.includes(".concord.json"), other.json);
  const branch = await webhook("pull_request", merged("acme/shop", 14, { login: "ben", title: "Feature branch", base: "develop" }));
  check("merges into a non-default branch are ignored", branch.status === 202, branch.json);
  const stranger = await webhook("pull_request", merged("acme/shop", 14, { login: "ben", title: "Elsewhere", installation: 999 }));
  check("an installation that isn't connected is ignored", stranger.status === 202, stranger.json);
  check("opened PRs are ignored", (await webhook("pull_request", { action: "opened" })).status === 202);

  console.log("revert");
  const rv = await webhook("pull_request", merged("acme/shop", 13, {
    login: "ana", title: 'Revert "Reports: download as spreadsheet"', body: "Reverts acme/shop#12" }));
  check("a revert marks the original merge", rv.status === 200 && rv.json.note === "revert of #12", rv.json);
  const afterRevert = (await api(cara, "/v1/alerts", { sessionId: "gh-cara-1", all: true })).json.alerts;
  check("cara's alert about the reverted merge is resolved", !afterRevert.some((a: any) => a.other.kind === "memory"), afterRevert);
  const brief = (await api(cara, "/v1/sessions/briefing", { sessionId: "gh-cara-2" })).json;
  check("reverted merges drop out of the briefing", !brief.recentMerges.some((r: any) => r.summary.includes("#12")), brief.recentMerges);

  const st = (await api(cara, "/v1/github")).json;
  check("status lists the connected account and recent events", st.configured && st.installations[0]?.account === "acme"
    && st.recent.some((e: any) => e.kind === "merge" && e.reverted), st);

  console.log("signing in another device");
  // ben is also in a second project, so one sign-in should cover both.
  await db.query("delete from projects where name = 'gh-test-2'");
  const ana2 = (await viaGitHub("/v1/projects", { name: "gh-test-2" }, "ana")).json.projects[0].token;
  await viaGitHub("/v1/join", { code: (await api(ana2, "/v1/invites", {})).json.code, device: "ben-laptop" }, "ben");

  nextDeviceUser = "Ben";
  const start = (await api(null, "/v1/login/start", { device: "ben-desktop" })).json;
  check("login starts GitHub's device flow", start.userCode === "WDJB-MJHT" && start.loginId?.length > 20, start);
  const p1 = (await api(null, "/v1/login/poll", { loginId: start.loginId })).json;
  check("polling before approval is pending", p1.status === "pending", p1);
  const p2 = (await api(null, "/v1/login/poll", { loginId: start.loginId })).json;
  check("after approval the device gets a token for every project the GitHub user is in",
    p2.status === "ok" && p2.github === "ben" && ["gh-test", "gh-test-2"].every((n) => p2.projects.some((p: any) => p.project === n)), p2);
  const desk = p2.projects?.find((p: any) => p.project === "gh-test")?.token;
  check("the new device's token works", (await api(desk, "/v1/me")).json.handle === "ben");
  check("the login can't be polled again", (await api(null, "/v1/login/poll", { loginId: start.loginId })).status === 410);

  const devs = (await api(desk, "/v1/devices")).json.devices;
  check("devices lists both of ben's devices and marks this one",
    devs.length === 2 && devs.find((d: any) => d.current)?.device === "ben-desktop" && devs.some((d: any) => d.device === "ben-laptop"), devs);
  check("ben's laptop token still works", (await api(ben, "/v1/me")).status === 200);
  const rev = (await api(desk, "/v1/devices/revoke", { device: "BEN-LAPTOP" })).json;
  check("revoking a device by name", rev.revoked === 1, rev);
  check("the revoked laptop is signed out", (await api(ben, "/v1/me")).status === 401);
  check("another member can't see ben's devices", !(await api(cara, "/v1/devices")).json.devices.some((d: any) => d.device.startsWith("ben")));
  await api(desk, "/v1/logout", {});
  check("logout revokes this device's token on the server", (await api(desk, "/v1/me")).status === 401);

  nextDeviceUser = "zed";
  const zs = (await api(null, "/v1/login/start", {})).json;
  await api(null, "/v1/login/poll", { loginId: zs.loginId });
  const zp = await api(null, "/v1/login/poll", { loginId: zs.loginId });
  check("a GitHub user who isn't a member gets no token", zp.status === 403 && zp.json.error.includes("zed"), zp.json);
  nextDeviceUser = "denied";
  const ds = (await api(null, "/v1/login/start", {})).json;
  await api(null, "/v1/login/poll", { loginId: ds.loginId });
  check("cancelling on GitHub is reported", (await api(null, "/v1/login/poll", { loginId: ds.loginId })).status === 403);
  nextDeviceUser = "cara";
  const scoped = (await api(null, "/v1/login/start", { project: "gh-test-2" })).json;
  await api(null, "/v1/login/poll", { loginId: scoped.loginId });
  check("--project limits sign-in to that project", (await api(null, "/v1/login/poll", { loginId: scoped.loginId })).status === 403);

  // The real CLI, in a fresh home directory, as cara on a new machine.
  nextDeviceUser = "cara";
  const home = mkdtempSync(path.join(tmpdir(), "concord-login-"));
  const repo = mkdtempSync(path.join(tmpdir(), "concord-repo-"));
  writeFileSync(path.join(repo, ".concord.json"), JSON.stringify({ project: "gh-test", server: CONCORD }));
  const cli = (...args: string[]) => new Promise<{ code: number; out: string }>((done) => {
    execFile("node", [new URL("../packages/cli/dist/concord.mjs", import.meta.url).pathname, ...args],
      { cwd: repo, env: { ...process.env, CONCORD_HOME: home, CONCORD_NO_BROWSER: "1", CONCORD_URL: "", CLAUDE_CONFIG_DIR: home } },
      (err, stdout, stderr) => done({ code: err ? (err as any).code ?? 1 : 0, out: stdout + stderr }));
  });
  const li = await cli("login", "--device", "cara-new-mac");
  check("`concord login` signs a new device in", li.code === 0 && li.out.includes("WDJB-MJHT") && li.out.includes("Signed in as cara"), li.out);
  const saved = JSON.parse(readFileSync(path.join(home, "credentials.json"), "utf8"))[CONCORD]["gh-test"];
  check("credentials are saved for the project", saved?.handle === "cara" && saved.token.startsWith("cc_live_"), saved);
  const dl = await cli("devices");
  check("`concord devices` lists this device", dl.code === 0 && /cara-new-mac.*\(this device\)/.test(dl.out) && dl.out.includes("cara-laptop"), dl.out);
  const lo = await cli("logout");
  check("`concord logout` signs out on the server too", lo.code === 0 && (await api(saved.token, "/v1/me")).status === 401, lo.out);

  nextDeviceUser = "Erin";
  const jc = await cli("join", (await api(ana, "/v1/invites", {})).json.code, "--device", "erin-mac");
  check("`concord join` signs in with GitHub", jc.code === 0 && jc.out.includes("WDJB-MJHT") && jc.out.includes('Joined "gh-test"') && jc.out.includes("as erin"), jc.out);
  const lv = await cli("leave");
  check("`concord leave` asks for confirmation when not interactive", lv.code !== 0 && lv.out.includes("--yes"), lv.out);
  const lv2 = await cli("leave", "--yes");
  const erinGone = JSON.parse(readFileSync(path.join(home, "credentials.json"), "utf8"))[CONCORD]?.["gh-test"];
  check("`concord leave --yes` deletes the account and the saved credentials", lv2.code === 0 && lv2.out.includes('You left "gh-test"') && !erinGone, lv2.out);
  console.log("leaving");
  const projectOf = async (name: string) => (await db.query("select id from projects where name = $1", [name])).rows[0]?.id;
  const ghTest = await projectOf("gh-test");
  const authored = async (who: string) =>
    Number((await db.query("select count(*) from memory_events where project_id = $1 and author = $2", [ghTest, who])).rows[0].count);
  const benMerges = await authored("ben");
  // ben's earlier devices were revoked above, so sign one in again (a token for each of his projects).
  nextDeviceUser = "ben";
  const relog = (await api(null, "/v1/login/start", { device: "ben-tablet" })).json;
  await api(null, "/v1/login/poll", { loginId: relog.loginId });
  const benTokens = (await api(null, "/v1/login/poll", { loginId: relog.loginId })).json.projects;
  const benTok = (name: string) => benTokens.find((p: any) => p.project === name).token;
  const ben1 = benTok("gh-test"), ben2 = benTok("gh-test-2");
  const left = await api(ben1, "/v1/leave", {});
  check("a member can delete their account", left.status === 200 && left.json.projectDeleted === false && left.json.newAdmin === null, left);
  check("their tokens stop working", (await api(ben1, "/v1/me")).status === 401);
  const benRows = await db.query(
    `select (select count(*) from members where project_id = $1 and handle = 'ben') as members,
            (select count(*) from sessions s join members m on m.id = s.member_id where m.handle = 'ben' and s.project_id = $1) as sessions`, [ghTest]);
  check("their membership and sessions are gone", Number(benRows.rows[0].members) === 0 && Number(benRows.rows[0].sessions) === 0, benRows.rows[0]);
  check("their merged work stays, authored by \"former member\"", benMerges > 0 && await authored("ben") === 0 && await authored("former member") === benMerges,
    { benMerges, after: await authored("former member") });
  const anaLeaves = await api(ana2, "/v1/leave", {});
  check("when the last admin leaves, the longest-standing member becomes admin", anaLeaves.json?.newAdmin === "ben", anaLeaves.json);
  check("the new admin can invite", (await api(ben2, "/v1/invites", {})).status === 200);
  const lastOut = await api(ben2, "/v1/leave", {});
  check("the last member leaving deletes the project", lastOut.json?.projectDeleted === true && !(await projectOf("gh-test-2")), lastOut.json);

  console.log("uninstall");
  const del = await webhook("installation", { action: "deleted", installation: { id: 111 } });
  check("uninstalling removes the binding", del.json.note.startsWith("installation removed from 1"), del.json);
  const late = await webhook("pull_request", merged("acme/shop", 15, { login: "ben", title: "After uninstall" }));
  check("merges after uninstalling are ignored", late.status === 202, late.json);
} finally {
  await app.close();
  fake.close();
  await db.query("delete from projects where name in ('gh-test', 'gh-test-2')");
  await db.end();
  await pool.end();
}

console.log(failures ? `\n${failures} check(s) failed` : "\nall GitHub checks passed");
process.exitCode = failures ? 1 : 0;
