// The "shared about me" web panel (spec: the author can always see, edit or hide what was shared about them).
// Sign-in: `concord open` asks for a one-time link (5 minutes); opening it sets a session cookie for 12 hours.
import { randomBytes } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { pool } from "./db/pool.ts";
import { hashSecret } from "./secrets.ts";
import * as store from "./store.ts";
import { HttpError, type Member } from "./store.ts";

const LINK_MINUTES = 5;
const SESSION_HOURS = 12;
const COOKIE = "concord_web";
const secure = () => ((process.env.CONCORD_PUBLIC_URL ?? "").startsWith("https:") ? "; Secure" : "");

const esc = (s: unknown) => String(s ?? "").replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);

/** Called by `concord open` with the member's API token. Returns a path to open in the browser. */
export async function createLink(m: Member): Promise<{ path: string; expiresInMinutes: number }> {
  const code = randomBytes(24).toString("base64url");
  await pool.query("delete from web_links where expires_at < now()");
  await pool.query(
    "insert into web_links (code_hash, member_id, expires_at) values ($1, $2, now() + make_interval(mins => $3))",
    [hashSecret(code), m.memberId, LINK_MINUTES]);
  return { path: `/me/open?code=${code}`, expiresInMinutes: LINK_MINUTES };
}

async function exchange(code: string): Promise<{ cookie: string }> {
  const { rows: [l] } = await pool.query(
    "update web_links set used_at = now() where code_hash = $1 and used_at is null and expires_at > now() returning member_id",
    [hashSecret(code)]);
  if (!l) throw new HttpError(400, "This link has expired or was already used. Run `concord open` again.");
  const token = randomBytes(32).toString("base64url");
  await pool.query("delete from web_sessions where expires_at < now()");
  await pool.query(
    "insert into web_sessions (token_hash, member_id, csrf, expires_at) values ($1, $2, $3, now() + make_interval(hours => $4))",
    [hashSecret(token), l.member_id, randomBytes(16).toString("hex"), SESSION_HOURS]);
  return { cookie: `${COOKIE}=${token}; Path=/me; HttpOnly; SameSite=Lax; Max-Age=${SESSION_HOURS * 3600}${secure()}` };
}

const tokenFrom = (req: FastifyRequest) =>
  req.headers.cookie?.split(/;\s*/).find((p) => p.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1);

async function webMember(req: FastifyRequest): Promise<(Member & { csrf: string; project: string }) | null> {
  const token = tokenFrom(req);
  if (!token) return null;
  const { rows: [r] } = await pool.query(
    `select w.csrf, m.id as member_id, m.project_id, m.handle, m.role, p.name as project
     from web_sessions w join members m on m.id = w.member_id join projects p on p.id = m.project_id
     where w.token_hash = $1 and w.expires_at > now()`, [hashSecret(token)]);
  if (!r) return null;
  return { memberId: r.member_id, projectId: r.project_id, handle: r.handle, role: r.role, tokenId: "", csrf: r.csrf, project: r.project };
}

// ---------- pages ----------

const STYLE = `
  :root { --ground:#F4F2EF; --ink:#1C1B1A; --dim:#6B6660; --line:#E2DED8; --amber:#F5A524; --card:#fff; }
  * { box-sizing: border-box; }
  body { margin: 0; background: var(--ground); color: var(--ink); font: 15px/1.5 Inter, system-ui, sans-serif; }
  main { max-width: 900px; margin: 0 auto; padding: 40px 20px 80px; }
  header { display: flex; align-items: center; gap: 12px; margin-bottom: 8px; }
  .mark { width: 22px; height: 22px; background: var(--amber); border-radius: 5px; }
  h1 { font-size: 24px; margin: 0; letter-spacing: -0.01em; }
  h2 { font-size: 17px; margin: 36px 0 4px; }
  .sub, .hint { color: var(--dim); }
  .hint { margin: 0 0 12px; font-size: 14px; }
  .item { background: var(--card); border: 1px solid var(--line); border-radius: 10px; padding: 14px 16px; margin: 10px 0; }
  .goal { font-weight: 600; }
  .meta { color: var(--dim); font-size: 13px; margin-top: 4px; }
  code { font: 12.5px ui-monospace, SFMono-Regular, Menlo, monospace; background: #F1EEEA; padding: 1px 5px; border-radius: 4px; }
  .pill { display: inline-block; font-size: 12px; font-weight: 600; padding: 1px 8px; border-radius: 99px; margin-right: 6px; }
  .on { background: #E3F3E6; color: #1F6F35; } .off { background: #EEE; color: #555; }
  .tier { background: #FDF0D8; color: #7A4B00; }
  .actions { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 10px; }
  form { display: inline; margin: 0; }
  button { font: inherit; font-size: 13px; border: 1px solid var(--line); background: #FAF9F7; border-radius: 7px; padding: 4px 10px; cursor: pointer; }
  button:hover { border-color: #C9C3BA; }
  details summary { cursor: pointer; font-size: 13px; color: var(--dim); }
  textarea { width: 100%; font: inherit; margin-top: 8px; padding: 8px; border: 1px solid var(--line); border-radius: 7px; }
  .empty { color: var(--dim); font-style: italic; }
  .top { display: flex; justify-content: space-between; align-items: center; }
`;

const layout = (title: string, body: string) =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">` +
  `<title>${esc(title)}</title><style>${STYLE}</style></head><body><main>${body}</main></body></html>`;

export const messagePage = (title: string, text: string) =>
  layout(title, `<header><div class="mark"></div><h1>${esc(title)}</h1></header><p>${esc(text)}</p>`);

const when = (iso: string) => new Date(iso).toISOString().slice(0, 16).replace("T", " ") + " UTC";
const TIER: Record<string, string> = { info: "Info", heads_up: "Heads-up", decision: "Decision", conflict: "Conflict" };

function cardHtml(c: store.SharedAboutMe["cards"][number], csrf: string): string {
  const why = c.visible ? "" : c.private ? "private session" : c.hidden ? "hidden by you"
    : c.status === "merged" || c.status === "abandoned" ? `finished (${c.status})` : c.stale ? "session idle 3+ days" : "";
  const post = (action: string, label: string, extra = "") =>
    `<form method="post" action="/me/cards/${esc(c.id)}/${action}"><input type="hidden" name="csrf" value="${esc(csrf)}">${extra}<button>${esc(label)}</button></form>`;
  const contracts = [...c.contractsUsed, ...c.contractsChanged.map((x) => `${x.name} (${x.kind}${x.to ? ` → ${x.to}` : ""})`)];
  return `<div class="item">
    <div><span class="pill ${c.visible ? "on" : "off"}">${c.visible ? "Shared with teammates" : `Not shared: ${esc(why)}`}</span>
      <span class="meta">${esc(c.status)}${c.auto ? " · placeholder (written by Concord from the files you edited)" : ""}</span></div>
    <div class="goal" style="margin-top:6px">${esc(c.goal)}</div>
    <div class="meta">${c.files.length ? `Files: ${c.files.slice(0, 12).map((f) => `<code>${esc(f)}</code>`).join(" ")}${c.files.length > 12 ? ` and ${c.files.length - 12} more` : ""}` : `Areas: ${c.areas.map((a) => `<code>${esc(a)}</code>`).join(" ") || "none"}`}</div>
    ${contracts.length ? `<div class="meta">Contracts: ${contracts.map((x) => `<code>${esc(x)}</code>`).join(" ")}</div>` : ""}
    <div class="meta">Updated ${when(c.updatedAt)} · session last active ${when(c.lastSeen)}</div>
    <div class="actions">
      ${c.hidden ? post("unhide", "Show to teammates") : post("hide", "Hide from teammates")}
      ${post(c.private ? "public" : "private", c.private ? "Make session shared" : "Make session private")}
      <details><summary>Edit what it says</summary>
        <form method="post" action="/me/cards/${esc(c.id)}/goal"><input type="hidden" name="csrf" value="${esc(csrf)}">
          <textarea name="goal" rows="2" maxlength="400" required minlength="5">${esc(c.goal)}</textarea><button>Save</button></form>
      </details>
    </div>
  </div>`;
}

function panel(m: { handle: string; project: string; csrf: string }, d: store.SharedAboutMe): string {
  const told = d.told.map((t) => `<div class="item">
      <div><span class="pill tier">${esc(TIER[t.tier] ?? t.tier)}</span><span class="meta">to ${esc(t.recipient)}'s session · ${when(t.at)}${t.open ? "" : " · resolved"}${t.delivered ? "" : " · not delivered yet"}${t.feedback ? ` · they marked it ${esc(t.feedback.replace("_", " "))}` : ""}</span></div>
      <div style="margin-top:6px">${esc(t.message)}</div>
      <div class="meta">About: ${esc(t.about)}</div></div>`).join("");
  const merges = d.merges.map((g) => `<div class="item"><div class="goal">${esc(g.summary)}</div>
      <div class="meta">${when(g.at)}${g.reverted ? " · reverted" : ""}${g.links.map((l) => ` · <a href="${esc(l)}">link</a>`).join("")}</div></div>`).join("");
  return layout(`Concord · ${m.handle}`, `
    <div class="top"><header><div class="mark"></div><h1>What Concord shares about you</h1></header>
      <form method="post" action="/me/logout"><input type="hidden" name="csrf" value="${esc(m.csrf)}"><button>Sign out</button></form></div>
    <div class="sub">${esc(m.handle)} in <b>${esc(m.project)}</b>. Your conversations never leave your computer; this is everything else.</div>

    <h2>Your work cards</h2>
    <p class="hint">Short summaries your sessions shared. Teammates' sessions see the ones marked shared.</p>
    ${d.cards.map((c) => cardHtml(c, m.csrf)).join("") || `<p class="empty">No work cards yet.</p>`}

    <h2>What teammates were told</h2>
    <p class="hint">Every message Concord sent to a teammate's session about your work or your merges.</p>
    ${told || `<p class="empty">Nothing yet.</p>`}

    <h2>Merged work credited to you</h2>
    <p class="hint">Project memory from merged pull requests and finished cards.</p>
    ${merges || `<p class="empty">Nothing yet.</p>`}
  `);
}

// ---------- routes ----------

export function registerWeb(app: FastifyInstance): void {
  // Form posts arrive urlencoded; parse them only for the panel's routes.
  app.register(async (scope) => {
    scope.addContentTypeParser("application/x-www-form-urlencoded", { parseAs: "string", bodyLimit: 16 * 1024 },
      (_req, body, done) => done(null, Object.fromEntries(new URLSearchParams(body as string))));

    const html = (reply: FastifyReply, code: number, body: string) =>
      reply.code(code).type("text/html").header("cache-control", "no-store").header("x-frame-options", "DENY")
        .header("content-security-policy", "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'")
        .header("referrer-policy", "no-referrer").send(body);
    const signedOut = (reply: FastifyReply) =>
      html(reply, 401, messagePage("Signed out", "Run `concord open` in your repository to open this page."));

    scope.get("/me/open", async (req, reply) => {
      try {
        const { cookie } = await exchange(String((req.query as any).code ?? ""));
        // Redirect so the one-time code doesn't stay in the address bar or history.
        return reply.header("set-cookie", cookie).header("referrer-policy", "no-referrer").redirect("/me");
      } catch (e) {
        if (e instanceof HttpError) return html(reply, e.status, messagePage("Couldn't open Concord", e.message));
        throw e;
      }
    });

    scope.get("/me", async (req, reply) => {
      const m = await webMember(req);
      if (!m) return signedOut(reply);
      return html(reply, 200, panel(m, await store.sharedAboutMe(m)));
    });

    const action = (path: string, run: (m: Member, id: string, body: Record<string, string>) => Promise<void>) =>
      scope.post(path, async (req, reply) => {
        const m = await webMember(req);
        if (!m) return signedOut(reply);
        const body = (req.body ?? {}) as Record<string, string>;
        if (body.csrf !== m.csrf) return html(reply, 403, messagePage("Not saved", "This form is out of date. Reload the page and try again."));
        try {
          await run(m, (req.params as any).id, body);
        } catch (e) {
          if (e instanceof HttpError || e instanceof z.ZodError) {
            return html(reply, e instanceof HttpError ? e.status : 400, messagePage("Not saved", e instanceof HttpError ? e.message : "Write 5–400 characters."));
          }
          throw e;
        }
        return reply.redirect("/me", 303);
      });

    action("/me/cards/:id/hide", (m, id) => store.setHidden(m, id, true));
    action("/me/cards/:id/unhide", (m, id) => store.setHidden(m, id, false));
    action("/me/cards/:id/private", (m, id) => store.setCardSessionPrivate(m, id, true));
    action("/me/cards/:id/public", (m, id) => store.setCardSessionPrivate(m, id, false));
    action("/me/cards/:id/goal", (m, id, b) => store.editGoal(m, id, z.string().trim().min(5).max(400).parse(b.goal)));

    scope.post("/me/logout", async (req, reply) => {
      const m = await webMember(req);
      if (m && ((req.body ?? {}) as Record<string, string>).csrf === m.csrf) {
        await pool.query("delete from web_sessions where token_hash = $1", [hashSecret(tokenFrom(req)!)]);
      }
      return html(reply.header("set-cookie", `${COOKIE}=; Path=/me; HttpOnly; SameSite=Lax; Max-Age=0${secure()}`), 200,
        messagePage("Signed out", "Run `concord open` to open this page again."));
    });
  });
}
