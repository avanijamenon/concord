// Projects, members and invites. Handles are GitHub usernames so merges from the GitHub app line up with cards.
import { pool } from "./db/pool.ts";
import { hashSecret, newInviteCode, newToken, normalizeInviteCode } from "./secrets.ts";
import { HttpError, type Member } from "./store.ts";

export const GITHUB_HANDLE = /^[a-z\d](?:[a-z\d]|-(?=[a-z\d])){0,38}$/i;
export const PROJECT_NAME = /^[a-z\d][a-z\d-]{1,48}[a-z\d]$/;
const INVITE_DAYS = 7;

export interface Credentials { project: string; handle: string; role: "admin" | "member"; token: string }

export async function createProject(name: string, handle: string): Promise<Credentials> {
  if (!PROJECT_NAME.test(name)) throw new HttpError(400, "project name must be 3–50 lowercase letters, digits or dashes");
  if (!GITHUB_HANDLE.test(handle)) throw new HttpError(400, "handle must be a valid GitHub username");
  const client = await pool.connect();
  try {
    await client.query("begin");
    const { rows } = await client.query("insert into projects (name) values ($1) on conflict (name) do nothing returning id", [name]);
    if (!rows[0]) throw new HttpError(409, `project "${name}" already exists`);
    const token = newToken();
    await client.query("insert into members (project_id, handle, role, token_hash) values ($1, $2, 'admin', $3)",
      [rows[0].id, handle.toLowerCase(), hashSecret(token)]);
    await client.query("commit");
    return { project: name, handle: handle.toLowerCase(), role: "admin", token };
  } catch (e) {
    await client.query("rollback");
    throw e;
  } finally {
    client.release();
  }
}

export async function createInvite(m: Member): Promise<{ code: string; expiresAt: string }> {
  if (m.role !== "admin") throw new HttpError(403, "only project admins can invite");
  const code = newInviteCode();
  const { rows } = await pool.query(
    `insert into invites (project_id, code_hash, created_by, expires_at)
     values ($1, $2, $3, now() + make_interval(days => $4)) returning expires_at`,
    [m.projectId, hashSecret(code), m.memberId, INVITE_DAYS]);
  return { code, expiresAt: new Date(rows[0].expires_at).toISOString() };
}

export async function join(code: string, handle: string): Promise<Credentials> {
  if (!GITHUB_HANDLE.test(handle)) throw new HttpError(400, "handle must be a valid GitHub username");
  const client = await pool.connect();
  try {
    await client.query("begin");
    // Lock the invite row so a code can only be redeemed once.
    const { rows: [inv] } = await client.query(
      `select i.id, i.project_id, p.name from invites i join projects p on p.id = i.project_id
       where i.code_hash = $1 and i.used_at is null and i.expires_at > now() for update`,
      [hashSecret(normalizeInviteCode(code))]);
    if (!inv) throw new HttpError(404, "invite code is invalid, used or expired");
    const token = newToken();
    const { rows } = await client.query(
      `insert into members (project_id, handle, role, token_hash) values ($1, $2, 'member', $3)
       on conflict (project_id, handle) do nothing returning id`, [inv.project_id, handle.toLowerCase(), hashSecret(token)]);
    if (!rows[0]) throw new HttpError(409, `${handle} is already a member of ${inv.name}`);
    await client.query("update invites set used_by = $2, used_at = now() where id = $1", [inv.id, rows[0].id]);
    await client.query("commit");
    return { project: inv.name, handle: handle.toLowerCase(), role: "member", token };
  } catch (e) {
    await client.query("rollback");
    throw e;
  } finally {
    client.release();
  }
}

export async function me(m: Member) {
  const { rows: [p] } = await pool.query("select name from projects where id = $1", [m.projectId]);
  return { project: p.name, handle: m.handle, role: m.role };
}

export async function listMembers(m: Member) {
  const { rows } = await pool.query(
    "select handle, role, created_at from members where project_id = $1 order by created_at", [m.projectId]);
  return rows.map((r) => ({ handle: r.handle, role: r.role, joinedAt: new Date(r.created_at).toISOString() }));
}
