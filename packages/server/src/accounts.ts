// Projects, members and invites. Handles are GitHub usernames so merges from the GitHub app line up with cards.
import { pool } from "./db/pool.ts";
import { hashSecret, newInviteCode, newToken, normalizeInviteCode } from "./secrets.ts";
import { HttpError, type Member } from "./store.ts";

export const GITHUB_HANDLE = /^[a-z\d](?:[a-z\d]|-(?=[a-z\d])){0,38}$/i;
export const PROJECT_NAME = /^[a-z\d][a-z\d-]{1,48}[a-z\d]$/;
const INVITE_DAYS = 7;

export interface Credentials { project: string; handle: string; role: "admin" | "member"; token: string }

export const DEVICE_NAME = /^[\w .'’()-]{1,64}$/u;
export const cleanDevice = (d: string | undefined) => (d && DEVICE_NAME.test(d.trim()) ? d.trim() : "unnamed device");

type Queryable = { query: (text: string, values?: unknown[]) => Promise<unknown> };

/** Issue a new sign-in token for one member on one device. Only its hash is stored. */
export async function issueToken(db: Queryable, memberId: string, device: string): Promise<string> {
  const token = newToken();
  await db.query("insert into member_tokens (member_id, token_hash, device) values ($1, $2, $3)", [memberId, hashSecret(token), device]);
  return token;
}

export function checkHandle(handle: string): void {
  if (!GITHUB_HANDLE.test(handle)) throw new HttpError(400, "handle must be a valid GitHub username");
}

/** Validate a new project's name before asking someone to sign in with GitHub for it. */
export async function checkNewProject(name: string): Promise<void> {
  if (!PROJECT_NAME.test(name)) throw new HttpError(400, "project name must be 3–50 lowercase letters, digits or dashes");
  const { rows } = await pool.query("select 1 from projects where name = $1", [name]);
  if (rows.length) throw new HttpError(409, `project "${name}" already exists`);
}

/** Check an invite is usable without redeeming it (redeemed when GitHub sign-in finishes). */
export async function checkInvite(code: string): Promise<{ inviteHash: string; project: string }> {
  const inviteHash = hashSecret(normalizeInviteCode(code));
  const { rows: [inv] } = await pool.query(
    `select p.name from invites i join projects p on p.id = i.project_id
     where i.code_hash = $1 and i.used_at is null and i.expires_at > now()`, [inviteHash]);
  if (!inv) throw new HttpError(404, "invite code is invalid, used or expired");
  return { inviteHash, project: inv.name };
}

/** `verified`: the handle was proven by GitHub sign-in rather than typed in. */
export async function createProject(name: string, handle: string, device?: string, verified = false): Promise<Credentials> {
  if (!PROJECT_NAME.test(name)) throw new HttpError(400, "project name must be 3–50 lowercase letters, digits or dashes");
  checkHandle(handle);
  const client = await pool.connect();
  try {
    await client.query("begin");
    const { rows } = await client.query("insert into projects (name) values ($1) on conflict (name) do nothing returning id", [name]);
    if (!rows[0]) throw new HttpError(409, `project "${name}" already exists`);
    const { rows: [mem] } = await client.query("insert into members (project_id, handle, role, verified) values ($1, $2, 'admin', $3) returning id",
      [rows[0].id, handle.toLowerCase(), verified]);
    const token = await issueToken(client, mem.id, cleanDevice(device));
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

/** Redeem an invite. `inviteHash` is given when finishing a GitHub sign-in that started from checkInvite. */
export async function join(code: string | { inviteHash: string }, handle: string, device?: string, verified = false): Promise<Credentials> {
  checkHandle(handle);
  const client = await pool.connect();
  try {
    await client.query("begin");
    // Lock the invite row so a code can only be redeemed once.
    const { rows: [inv] } = await client.query(
      `select i.id, i.project_id, p.name from invites i join projects p on p.id = i.project_id
       where i.code_hash = $1 and i.used_at is null and i.expires_at > now() for update`,
      [typeof code === "string" ? hashSecret(normalizeInviteCode(code)) : code.inviteHash]);
    if (!inv) throw new HttpError(404, "invite code is invalid, used or expired");
    const { rows } = await client.query(
      `insert into members (project_id, handle, role, verified) values ($1, $2, 'member', $3)
       on conflict (project_id, handle) do nothing returning id`, [inv.project_id, handle.toLowerCase(), verified]);
    if (!rows[0]) throw new HttpError(409, `${handle} is already a member of ${inv.name}; on a new device, run \`concord login\` instead`);
    const token = await issueToken(client, rows[0].id, cleanDevice(device));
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
    "select handle, role, verified, created_at from members where project_id = $1 order by created_at", [m.projectId]);
  return rows.map((r) => ({ handle: r.handle, role: r.role, verified: r.verified, joinedAt: new Date(r.created_at).toISOString() }));
}

// ---------- devices ----------

export async function listDevices(m: Member) {
  const { rows } = await pool.query(
    "select id, device, created_at, last_used_at from member_tokens where member_id = $1 order by created_at", [m.memberId]);
  return rows.map((r) => ({
    id: r.id, device: r.device, createdAt: new Date(r.created_at).toISOString(),
    lastUsedAt: r.last_used_at ? new Date(r.last_used_at).toISOString() : null, current: r.id === m.tokenId,
  }));
}

/** Revoke this member's tokens for a device, by name or by id (an id prefix of 8+ characters is enough). */
export async function revokeDevice(m: Member, which: string): Promise<number> {
  const { rowCount } = await pool.query(
    `delete from member_tokens where member_id = $1
       and (lower(device) = lower($2) or (length($2) >= 8 and id::text like $2 || '%'))`, [m.memberId, which]);
  return rowCount ?? 0;
}

export async function logout(m: Member): Promise<void> {
  await pool.query("delete from member_tokens where id = $1", [m.tokenId]);
}

// ---------- leaving (account deletion) ----------

export const FORMER_MEMBER = "former member";

/**
 * Delete this member from the project: devices, sessions, work cards and every alert about them go.
 * Merged work they authored stays in project memory (teammates' "already merged" warnings rely on it),
 * with the author shown as "former member". The last member leaving deletes the whole project.
 * If the last admin leaves, the longest-standing remaining member becomes admin.
 */
export async function leave(m: Member): Promise<{ projectDeleted: boolean; newAdmin: string | null }> {
  const client = await pool.connect();
  try {
    await client.query("begin");
    // Serialize leaves within a project so two members can't both think the other remains.
    await client.query("select id from projects where id = $1 for update", [m.projectId]);
    const { rows: others } = await client.query(
      "select id, handle, role from members where project_id = $1 and id <> $2 order by created_at", [m.projectId, m.memberId]);
    if (!others.length) {
      await client.query("delete from projects where id = $1", [m.projectId]);
      await client.query("commit");
      return { projectDeleted: true, newAdmin: null };
    }
    let newAdmin: string | null = null;
    if (m.role === "admin" && !others.some((o) => o.role === "admin")) {
      await client.query("update members set role = 'admin' where id = $1", [others[0].id]);
      newAdmin = others[0].handle;
    }
    await client.query("update memory_events set author = $3 where project_id = $1 and author = $2", [m.projectId, m.handle, FORMER_MEMBER]);
    await client.query("delete from members where id = $1", [m.memberId]);
    await client.query("commit");
    return { projectDeleted: false, newAdmin };
  } catch (e) {
    await client.query("rollback");
    throw e;
  } finally {
    client.release();
  }
}
