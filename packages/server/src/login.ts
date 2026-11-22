// GitHub sign-in (device flow) for `concord login`, `concord join` and `concord project create`.
//
// The server talks to GitHub, not the CLI, so the server itself learns which GitHub user approved the code and
// can't be handed a made-up username. That username becomes (or must match) the person's Concord handle.
// The GitHub user token is used once and never stored.
//   login:  a token for this device in every project where that username is a member.
//   join:   redeem an invite as that username (the invite is only used once sign-in succeeds).
//   create: create a project with that username as its admin.
import { randomBytes } from "node:crypto";
import { pool } from "./db/pool.ts";
import { hashSecret } from "./secrets.ts";
import { githubConfig } from "./github.ts";
import { HttpError } from "./store.ts";
import { cleanDevice, createProject, issueToken, join, type Credentials } from "./accounts.ts";

export type SignInKind = "login" | "join" | "create";

export interface SignInStart { loginId: string; userCode: string; verificationUri: string; interval: number; expiresIn: number }

async function githubPost<T>(url: string, body: Record<string, string>): Promise<T> {
  const res = await fetch(url, {
    method: "POST", headers: { accept: "application/json", "content-type": "application/json", "user-agent": "concord-server" },
    body: JSON.stringify(body), signal: AbortSignal.timeout(10_000),
  });
  const json = await res.json().catch(() => ({})) as T & { error?: string };
  if (!res.ok && !json.error) throw new HttpError(502, `GitHub returned ${res.status}`);
  return json;
}

/** Whether this server verifies handles through GitHub (it has a GitHub App configured). */
export const githubSignIn = () => !!githubConfig();

/**
 * Start a GitHub sign-in.
 * @param project  login: only this project; create: the project to create.
 * @param claimed  a username the person typed (--github); sign-in fails if GitHub says otherwise.
 */
export async function startSignIn(kind: SignInKind, opts: { device?: string; project?: string; inviteHash?: string; claimed?: string }): Promise<SignInStart> {
  const c = githubConfig();
  if (!c) throw new HttpError(503, "this server has no GitHub App configured, so GitHub sign-in isn't available; ask an admin for an invite instead");
  const r = await githubPost<{ device_code?: string; user_code?: string; verification_uri?: string; expires_in?: number; interval?: number; error?: string }>(
    `${c.webUrl}/login/device/code`, { client_id: c.clientId });
  if (r.error === "device_flow_disabled") throw new HttpError(503, "GitHub sign-in isn't enabled for this server's GitHub App (turn on \"Enable Device Flow\" in its settings)");
  if (!r.device_code || !r.user_code) throw new HttpError(502, `GitHub refused to start sign-in${r.error ? ` (${r.error})` : ""}`);

  const loginId = randomBytes(24).toString("base64url");
  await pool.query("delete from device_logins where expires_at < now()");
  await pool.query(
    `insert into device_logins (login_hash, device_code, device, project, interval_s, expires_at, kind, invite_hash, claimed_handle)
     values ($1, $2, $3, $4, $5, now() + make_interval(secs => $6), $7, $8, $9)`,
    [hashSecret(loginId), r.device_code, cleanDevice(opts.device), opts.project ?? null, r.interval ?? 5, r.expires_in ?? 900,
      kind, opts.inviteHash ?? null, opts.claimed?.toLowerCase() ?? null]);
  return { loginId, userCode: r.user_code, verificationUri: r.verification_uri ?? `${c.webUrl}/login/device`, interval: r.interval ?? 5, expiresIn: r.expires_in ?? 900 };
}

export type PollResult =
  | { status: "pending"; interval: number }
  | { status: "ok"; github: string; projects: Credentials[] };

export async function pollSignIn(loginId: string): Promise<PollResult> {
  const c = githubConfig();
  if (!c) throw new HttpError(503, "this server has no GitHub App configured");
  const id = hashSecret(loginId);
  const { rows: [l] } = await pool.query("select * from device_logins where login_hash = $1", [id]);
  if (!l || new Date(l.expires_at) < new Date()) {
    await pool.query("delete from device_logins where login_hash = $1", [id]);
    throw new HttpError(410, "this sign-in code has expired; run the command again");
  }
  // Ask GitHub no more often than it allows, however often the CLI polls.
  if (new Date(l.next_poll_at) > new Date()) return { status: "pending", interval: l.interval_s };

  const r = await githubPost<{ access_token?: string; error?: string; interval?: number }>(`${c.webUrl}/login/oauth/access_token`, {
    client_id: c.clientId, device_code: l.device_code, grant_type: "urn:ietf:params:oauth:grant-type:device_code",
  });
  if (r.error === "authorization_pending" || r.error === "slow_down") {
    const interval = r.error === "slow_down" ? (r.interval ?? l.interval_s + 5) : l.interval_s;
    await pool.query("update device_logins set interval_s = $2::int, next_poll_at = now() + make_interval(secs => $2::int) where login_hash = $1", [id, interval]);
    return { status: "pending", interval };
  }
  await pool.query("delete from device_logins where login_hash = $1", [id]);
  if (r.error === "access_denied") throw new HttpError(403, "sign-in was cancelled on GitHub");
  if (r.error === "expired_token") throw new HttpError(410, "this sign-in code has expired; run the command again");
  if (!r.access_token) throw new HttpError(502, `GitHub sign-in failed${r.error ? ` (${r.error})` : ""}`);

  const res = await fetch(`${c.apiUrl}/user`, {
    headers: { authorization: `Bearer ${r.access_token}`, accept: "application/vnd.github+json", "user-agent": "concord-server" },
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new HttpError(502, "couldn't read your GitHub profile");
  const github = ((await res.json()) as { login: string }).login.toLowerCase();
  if (l.claimed_handle && l.claimed_handle !== github) {
    throw new HttpError(403, `you signed in to GitHub as ${github}, not ${l.claimed_handle}`);
  }

  if (l.kind === "join") return { status: "ok", github, projects: [await join({ inviteHash: l.invite_hash }, github, l.device, true)] };
  if (l.kind === "create") return { status: "ok", github, projects: [await createProject(l.project, github, l.device, true)] };

  const { rows: memberships } = await pool.query(
    `update members m set verified = true from projects p
     where p.id = m.project_id and m.handle = $1 and ($2::text is null or p.name = $2)
     returning m.id, m.handle, m.role, p.name`, [github, l.project]);
  if (!memberships.length) {
    throw new HttpError(403, l.project
      ? `GitHub user ${github} isn't a member of "${l.project}" on this server; ask an admin for an invite`
      : `GitHub user ${github} isn't a member of any project on this server; ask an admin for an invite`);
  }
  memberships.sort((a, b) => a.name.localeCompare(b.name));
  const projects: Credentials[] = [];
  for (const m of memberships) {
    projects.push({ project: m.name, handle: m.handle, role: m.role, token: await issueToken(pool, m.id, l.device) });
  }
  return { status: "ok", github, projects };
}
