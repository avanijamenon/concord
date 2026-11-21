// GitHub App integration: merged pull requests and reverts become project memory.
//
// Linking: an admin runs `concord github connect`, which opens /github/connect with a one-time state. That page
// sets a cookie and sends the browser to the app's install page. GitHub returns to /github/callback with an
// OAuth code (the app asks for user authorization during install). We check that this GitHub user can see the
// installation before binding it to the project, so nobody can claim another team's installation by its id.
//
// Opt-in: an installation can cover many repos, and several Concord projects can share one installation. A merge
// counts for a project only if the repo's default branch has a .concord.json naming that project.
import { createHmac, createSign, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { areaOf } from "@concord/shared";
import { pool, toVector } from "./db/pool.ts";
import { embed } from "./embed.ts";
import { hashSecret } from "./secrets.ts";
import { HttpError, matchMemory, type Member } from "./store.ts";

// ---------- configuration ----------

export interface GitHubConfig {
  appId: string;
  slug: string;
  clientId: string;
  clientSecret: string;
  webhookSecret: string;
  privateKey: string;
  apiUrl: string;
  webUrl: string;
  /** Where browsers reach this server (for the connect link). */
  publicUrl: string;
}

/** Written by `npm run github:register` in development. */
const DEV_APP_FILE = fileURLToPath(new URL("../../../.concord-local/github-app.json", import.meta.url));

let cached: GitHubConfig | null | undefined;

/** GitHub settings from GITHUB_* env vars, else the dev app file. Null when the integration isn't configured. */
export function githubConfig(): GitHubConfig | null {
  if (cached !== undefined) return cached;
  const env = process.env;
  const file = env.CONCORD_GITHUB_APP_FILE ?? DEV_APP_FILE;
  const saved = !env.GITHUB_APP_ID && existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
  const privateKey = env.GITHUB_PRIVATE_KEY?.replace(/\\n/g, "\n")
    ?? (env.GITHUB_PRIVATE_KEY_FILE ? readFileSync(env.GITHUB_PRIVATE_KEY_FILE, "utf8") : saved.pem);
  const c = {
    appId: env.GITHUB_APP_ID ?? (saved.id ? String(saved.id) : undefined),
    slug: env.GITHUB_APP_SLUG ?? saved.slug,
    clientId: env.GITHUB_CLIENT_ID ?? saved.client_id,
    clientSecret: env.GITHUB_CLIENT_SECRET ?? saved.client_secret,
    webhookSecret: env.GITHUB_WEBHOOK_SECRET ?? saved.webhook_secret,
    privateKey,
    apiUrl: (env.GITHUB_API_URL ?? "https://api.github.com").replace(/\/+$/, ""),
    webUrl: (env.GITHUB_WEB_URL ?? "https://github.com").replace(/\/+$/, ""),
    publicUrl: (env.CONCORD_PUBLIC_URL ?? `http://127.0.0.1:${env.PORT ?? 4317}`).replace(/\/+$/, ""),
  };
  const complete = c.appId && c.slug && c.clientId && c.clientSecret && c.webhookSecret && c.privateKey;
  cached = complete ? (c as GitHubConfig) : null;
  return cached;
}

function requireConfig(): GitHubConfig {
  const c = githubConfig();
  if (!c) throw new HttpError(503, "the GitHub integration isn't configured on this server");
  return c;
}

// ---------- GitHub API ----------

const b64url = (b: Buffer | string) => Buffer.from(b).toString("base64url");

/** A short-lived JWT that authenticates as the app itself. */
function appJwt(c: GitHubConfig): string {
  const now = Math.floor(Date.now() / 1000);
  const body = `${b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }))}.${b64url(JSON.stringify({ iat: now - 60, exp: now + 540, iss: c.appId }))}`;
  return `${body}.${createSign("RSA-SHA256").update(body).sign(c.privateKey).toString("base64url")}`;
}

async function gh<T>(c: GitHubConfig, token: string, path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  const res = await fetch(path.startsWith("http") ? path : `${c.apiUrl}${path}`, {
    method: init.method ?? "GET",
    headers: {
      authorization: `Bearer ${token}`, accept: "application/vnd.github+json",
      "x-github-api-version": "2022-11-28", "user-agent": "concord-server",
      ...(init.body ? { "content-type": "application/json" } : {}),
    },
    body: init.body ? JSON.stringify(init.body) : undefined,
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new GitHubError(res.status, `GitHub ${init.method ?? "GET"} ${path}: ${res.status}`);
  return res.json() as Promise<T>;
}

class GitHubError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

const tokenCache = new Map<number, { token: string; expires: number }>();

async function installationToken(c: GitHubConfig, installationId: number): Promise<string> {
  const hit = tokenCache.get(installationId);
  if (hit && hit.expires > Date.now() + 60_000) return hit.token;
  const r = await gh<{ token: string; expires_at: string }>(c, appJwt(c), `/app/installations/${installationId}/access_tokens`, { method: "POST" });
  tokenCache.set(installationId, { token: r.token, expires: Date.parse(r.expires_at) });
  return r.token;
}

/** Project name from the repo's committed .concord.json on its default branch, or null. */
async function repoProject(c: GitHubConfig, token: string, repo: string, ref: string): Promise<string | null> {
  try {
    const f = await gh<{ content?: string }>(c, token, `/repos/${repo}/contents/.concord.json?ref=${encodeURIComponent(ref)}`);
    const parsed = JSON.parse(Buffer.from(f.content ?? "", "base64").toString("utf8"));
    return typeof parsed.project === "string" ? parsed.project : null;
  } catch (e) {
    if (e instanceof GitHubError && e.status === 404) return null;
    if (e instanceof SyntaxError) return null;
    throw e;
  }
}

/** Paths a PR touched, including the old path of renamed files. GitHub caps this list at 3000 files. */
async function prFiles(c: GitHubConfig, token: string, repo: string, n: number): Promise<string[]> {
  const files: string[] = [];
  for (let page = 1; page <= 30; page++) {
    const batch = await gh<{ filename: string; previous_filename?: string }[]>(c, token, `/repos/${repo}/pulls/${n}/files?per_page=100&page=${page}`);
    for (const f of batch) files.push(f.filename, ...(f.previous_filename ? [f.previous_filename] : []));
    if (batch.length < 100) break;
  }
  return [...new Set(files)];
}

// ---------- linking an installation to a project ----------

const STATE_COOKIE = "concord_gh_link";
const STATE_MINUTES = 15;

/** Admin-only: a one-time link the admin opens in a browser to install or configure the app. */
export async function startLink(m: Member): Promise<{ url: string; app: string; expiresAt: string }> {
  const c = requireConfig();
  if (m.role !== "admin") throw new HttpError(403, "only project admins can connect GitHub");
  const state = randomBytes(24).toString("base64url");
  const { rows: [r] } = await pool.query(
    `insert into github_link_states (state_hash, project_id, member_id, expires_at)
     values ($1, $2, $3, now() + make_interval(mins => $4)) returning expires_at`,
    [hashSecret(state), m.projectId, m.memberId, STATE_MINUTES]);
  await pool.query("delete from github_link_states where expires_at < now()");
  return { url: `${c.publicUrl}/github/connect?state=${state}`, app: c.slug, expiresAt: new Date(r.expires_at).toISOString() };
}

/** Step 1 in the browser: remember the state in a cookie, then go to GitHub's install page. */
export async function connectRedirect(state: string | undefined): Promise<{ location: string; cookie: string }> {
  const c = requireConfig();
  if (!state) throw new HttpError(400, "missing state");
  const { rows } = await pool.query("select 1 from github_link_states where state_hash = $1 and expires_at > now()", [hashSecret(state)]);
  if (!rows.length) throw new HttpError(400, "this link has expired or was already used; run `concord github connect` again");
  const secure = c.publicUrl.startsWith("https:") ? "; Secure" : "";
  return {
    location: `${c.webUrl}/apps/${c.slug}/installations/new?state=${encodeURIComponent(state)}`,
    cookie: `${STATE_COOKIE}=${state}; Path=/github; HttpOnly; SameSite=Lax; Max-Age=${STATE_MINUTES * 60}${secure}`,
  };
}

export const clearStateCookie = `${STATE_COOKIE}=; Path=/github; HttpOnly; SameSite=Lax; Max-Age=0`;

export function stateFromCookie(header: string | undefined): string | undefined {
  return header?.split(/;\s*/).find((p) => p.startsWith(`${STATE_COOKIE}=`))?.slice(STATE_COOKIE.length + 1) || undefined;
}

/** Step 2: GitHub sends the browser back with an OAuth code and the installation id. */
export async function completeLink(q: { state?: string; code?: string; installationId?: string }): Promise<{ project: string; account: string }> {
  const c = requireConfig();
  if (!q.state) throw new HttpError(400, "no pending link in this browser; run `concord github connect` again");
  if (!q.code || !q.installationId) throw new HttpError(400, "GitHub didn't return an installation; was the install cancelled?");
  const installationId = Number(q.installationId);
  if (!Number.isSafeInteger(installationId)) throw new HttpError(400, "bad installation id");

  const { rows: [link] } = await pool.query(
    "delete from github_link_states where state_hash = $1 and expires_at > now() returning project_id, member_id", [hashSecret(q.state)]);
  if (!link) throw new HttpError(400, "this link has expired or was already used; run `concord github connect` again");

  // Exchange the code for a user token, and confirm this user can see the installation they came back with.
  const res = await fetch(`${c.webUrl}/login/oauth/access_token`, {
    method: "POST", headers: { accept: "application/json", "content-type": "application/json" },
    body: JSON.stringify({ client_id: c.clientId, client_secret: c.clientSecret, code: q.code }),
    signal: AbortSignal.timeout(10_000),
  });
  const tok = (await res.json()) as { access_token?: string };
  if (!tok.access_token) throw new HttpError(400, "GitHub didn't accept the authorization code");
  const user = await gh<{ login: string }>(c, tok.access_token, "/user");
  let account: string | undefined;
  for (let page = 1; page <= 10 && !account; page++) {
    const r = await gh<{ installations: { id: number; account: { login: string } }[] }>(c, tok.access_token, `/user/installations?per_page=100&page=${page}`);
    account = r.installations.find((i) => i.id === installationId)?.account.login;
    if (r.installations.length < 100) break;
  }
  if (!account) throw new HttpError(403, `GitHub user ${user.login} doesn't have access to that installation`);

  await pool.query(
    `insert into github_installations (installation_id, project_id, account_login, linked_by, github_user)
     values ($1, $2, $3, $4, $5)
     on conflict (installation_id, project_id) do update set account_login = excluded.account_login,
       linked_by = excluded.linked_by, github_user = excluded.github_user`,
    [installationId, link.project_id, account, link.member_id, user.login.toLowerCase()]);
  const { rows: [p] } = await pool.query("select name from projects where id = $1", [link.project_id]);
  return { project: p.name, account };
}

export async function status(m: Member) {
  const c = githubConfig();
  const { rows: installs } = await pool.query(
    "select account_login, github_user, created_at from github_installations where project_id = $1 order by created_at", [m.projectId]);
  const { rows: recent } = await pool.query(
    `select kind, author, summary, created_at, reverted_at from memory_events
     where project_id = $1 and external_id like 'github:%' order by created_at desc limit 5`, [m.projectId]);
  return {
    configured: !!c, app: c?.slug ?? null, appUrl: c ? `${c.webUrl}/apps/${c.slug}` : null,
    installations: installs.map((r) => ({ account: r.account_login, linkedBy: r.github_user, at: new Date(r.created_at).toISOString() })),
    recent: recent.map((r) => ({ kind: r.kind, author: r.author, summary: r.summary, at: new Date(r.created_at).toISOString(), reverted: !!r.reverted_at })),
  };
}

// ---------- webhooks ----------

export function verifySignature(secret: string, body: Buffer, header: string | undefined): boolean {
  if (!header?.startsWith("sha256=")) return false;
  const expected = Buffer.from(`sha256=${createHmac("sha256", secret).update(body).digest("hex")}`);
  const got = Buffer.from(header);
  return got.length === expected.length && timingSafeEqual(got, expected);
}

export type WebhookOutcome = { handled: boolean; note: string };

/** Verify and process one delivery. Throws HttpError(401) on a bad signature. */
export async function handleWebhook(headers: Record<string, string | string[] | undefined>, raw: Buffer): Promise<WebhookOutcome> {
  const c = requireConfig();
  if (!verifySignature(c.webhookSecret, raw, headers["x-hub-signature-256"] as string | undefined)) {
    throw new HttpError(401, "bad signature");
  }
  const event = headers["x-github-event"] as string | undefined;
  const payload = JSON.parse(raw.toString("utf8"));

  if (event === "ping") return { handled: true, note: "pong" };
  if (event === "installation" && payload.action === "deleted") {
    const { rowCount } = await pool.query("delete from github_installations where installation_id = $1", [payload.installation.id]);
    return { handled: true, note: `installation removed from ${rowCount} project(s)` };
  }
  if (event === "pull_request" && payload.action === "closed" && payload.pull_request?.merged) {
    return onMerged(c, payload);
  }
  return { handled: false, note: `ignored ${event}${payload.action ? `.${payload.action}` : ""}` };
}

interface PullRequestPayload {
  installation?: { id: number };
  repository: { id: number; full_name: string; name: string; default_branch: string };
  pull_request: {
    number: number; title: string; body: string | null; html_url: string; merged_at: string;
    user: { login: string }; base: { ref: string };
  };
}

/** GitHub's "Revert" button writes `Reverts owner/repo#123` into the body. */
function revertedPr(pr: PullRequestPayload["pull_request"], repo: string): number | null {
  const m = pr.body?.match(/^Reverts\s+([\w.-]+\/[\w.-]+)#(\d+)/m);
  return m && m[1].toLowerCase() === repo.toLowerCase() ? Number(m[2]) : null;
}

const MERGED_CARD_SHARE = 0.5;

async function onMerged(c: GitHubConfig, p: PullRequestPayload): Promise<WebhookOutcome> {
  const { repository: repo, pull_request: pr } = p;
  if (!p.installation) return { handled: false, note: "no installation on payload" };
  if (pr.base.ref !== repo.default_branch) return { handled: false, note: `merge into ${pr.base.ref}, not ${repo.default_branch}` };

  const { rows: bound } = await pool.query(
    `select p.id, p.name from github_installations g join projects p on p.id = g.project_id where g.installation_id = $1`,
    [p.installation.id]);
  if (!bound.length) return { handled: false, note: "installation isn't connected to a Concord project" };

  const token = await installationToken(c, p.installation.id);
  const projectName = await repoProject(c, token, repo.full_name, repo.default_branch);
  const project = bound.find((b) => b.name === projectName);
  if (!project) return { handled: false, note: `${repo.full_name} doesn't opt in to a connected project (.concord.json)` };

  const externalId = `github:${repo.id}:pr:${pr.number}`;
  const { rows: seen } = await pool.query("select id from memory_events where project_id = $1 and external_id = $2", [project.id, externalId]);
  if (seen.length) return { handled: true, note: "already recorded" };

  const files = await prFiles(c, token, repo.full_name, pr.number);
  const areas = [...new Set(files.map(areaOf))].filter((a) => a !== ".");
  const author = pr.user.login.toLowerCase();
  const summary = `${pr.title} (${repo.name}#${pr.number})`;

  const reverts = revertedPr(pr, repo.full_name);
  if (reverts !== null) {
    const { rows: undone } = await pool.query(
      `update memory_events set reverted_at = now() where project_id = $1 and external_id = $2 and reverted_at is null returning id`,
      [project.id, `github:${repo.id}:pr:${reverts}`]);
    if (undone.length) {
      await pool.query("update alerts set state = 'resolved', updated_at = now() where memory_b = $1 and state = 'open'", [undone[0].id]);
    }
    await insertMemory(project.id, "revert", author, summary, areas, files, [], [pr.html_url], null, null, pr.merged_at, externalId);
    return { handled: true, note: `revert of #${reverts}${undone.length ? "" : " (original merge not on record)"}` };
  }

  // The author's active cards that this PR mostly covers are now done: close them and carry their goal and
  // contract changes into the memory event, so later matching sees the neutral description too.
  const { rows: cards } = await pool.query(
    `select c.id, c.goal, c.auto, c.files, c.contracts_changed,
       cardinality(array(select unnest(c.files) intersect select unnest($3::text[]))) as hit
     from work_cards c join members m on m.id = c.member_id
     where c.project_id = $1 and m.handle = $2 and c.status not in ('merged', 'abandoned') and cardinality(c.files) > 0`,
    [project.id, author, files]);
  const covered = cards
    .filter((r) => r.hit > 0 && r.hit / r.files.length >= MERGED_CARD_SHARE)
    .sort((a, b) => b.hit - a.hit);
  const best = covered.find((r) => !r.auto) ?? covered[0];

  const embedText = best && !best.auto ? `${pr.title}. ${best.goal}` : pr.title;
  const memoryId = await insertMemory(project.id, "merge", author, summary, areas, files, best?.contracts_changed ?? [],
    [pr.html_url], best?.id ?? null, await embed(embedText), pr.merged_at, externalId);
  if (!memoryId) return { handled: true, note: "already recorded" };

  if (covered.length) {
    const ids = covered.map((r) => r.id);
    await pool.query("update work_cards set status = 'merged', updated_at = now() where id = any($1)", [ids]);
    await pool.query("update alerts set state = 'resolved', updated_at = now() where (card_a = any($1) or card_b = any($1)) and state = 'open'", [ids]);
  }
  await matchMemory(memoryId);
  return { handled: true, note: `merge recorded${covered.length ? `, closed ${covered.length} card(s)` : ""}` };
}

async function insertMemory(
  projectId: string, kind: "merge" | "revert", author: string, summary: string, areas: string[], files: string[],
  contracts: unknown[], links: string[], sourceCard: string | null, embedding: number[] | null, at: string, externalId: string,
): Promise<string | null> {
  const { rows } = await pool.query(
    `insert into memory_events (project_id, kind, author, summary, areas, files, contracts_changed, links, source_card, embedding, created_at, external_id)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
     on conflict (project_id, external_id) do nothing returning id`,
    [projectId, kind, author, summary, areas, files, JSON.stringify(contracts), links, sourceCard, toVector(embedding), at, externalId]);
  return rows[0]?.id ?? null;
}
