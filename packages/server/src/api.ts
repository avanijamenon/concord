import Fastify, { type FastifyRequest } from "fastify";
import rateLimit from "@fastify/rate-limit";
import { hashSecret } from "./secrets.ts";
import { z } from "zod";
import { CARD_STATUSES, CONTRACT_CHANGE_KINDS } from "@concord/shared";
import * as store from "./store.ts";
import * as accounts from "./accounts.ts";
import * as github from "./github.ts";
import * as login from "./login.ts";
import * as web from "./web.ts";

const contractChange = z.object({ name: z.string().min(1), kind: z.enum(CONTRACT_CHANGE_KINDS as [string, ...string[]]), to: z.string().optional() });
const cardInput = z.object({
  goal: z.string().min(5).max(400),
  areas: z.array(z.string()).default([]),
  files: z.array(z.string()).default([]),
  contractsUsed: z.array(z.string()).default([]),
  contractsChanged: z.array(contractChange).default([]),
  status: z.enum(CARD_STATUSES as [string, ...string[]]).default("exploring"),
});
const sessionBody = z.object({ sessionId: z.string().min(1) });

const esc = (s: string) => s.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);

export async function buildApi() {
  const app = Fastify({
    logger: { level: process.env.LOG_LEVEL ?? "info" },
    // Behind a proxy (Fly, Render, nginx), trust X-Forwarded-For so rate limits see the real client address.
    trustProxy: process.env.CONCORD_TRUST_PROXY === "true",
  });

  // Rate limits: generous per token for the connector (it calls on every tool use), strict per address for the
  // unauthenticated account routes (OPEN_LIMIT), which create rows and start GitHub sign-ins.
  const perMinute = (name: string, fallback: number) => Number(process.env[name] || fallback);
  // Awaited so its route hook is in place before the routes below are added.
  await app.register(rateLimit, {
    max: perMinute("CONCORD_RATE_LIMIT", 600), timeWindow: "1 minute",
    keyGenerator: (req) => {
      const token = req.headers.authorization?.replace(/^Bearer /, "");
      return token ? `t:${hashSecret(token).slice(0, 32)}` : `ip:${req.ip}`;
    },
    // Webhooks are checked by signature, and GitHub sends them from a few shared addresses.
    allowList: (req) => req.url === "/health" || req.url === "/github/webhook",
  });

  async function member(req: FastifyRequest) {
    const token = req.headers.authorization?.replace(/^Bearer /, "");
    const m = await store.authenticate(token);
    if (!m) throw new store.HttpError(401, "unknown token");
    return m;
  }

  app.setErrorHandler((err: any, _req, reply) => {
    if (err instanceof z.ZodError) return reply.code(400).send({ error: "invalid request", issues: err.issues });
    if (err instanceof store.HttpError) return reply.code(err.status).send({ error: err.message });
    // Errors Fastify and its plugins raise with a client status (rate limit 429, malformed JSON 400, ...).
    if (typeof err?.statusCode === "number" && err.statusCode >= 400 && err.statusCode < 500) {
      return reply.code(err.statusCode).send({ error: err.message });
    }
    app.log.error(err);
    return reply.code(500).send({ error: "internal error" });
  });

  app.get("/health", async () => ({ ok: true, service: "concord", apiVersion: 1 }));
  const open = { config: { rateLimit: { max: perMinute("CONCORD_OPEN_RATE_LIMIT", 10), timeWindow: "1 minute", keyGenerator: (req: FastifyRequest) => `open:${req.ip}` } } };

  // ---- accounts (project creation and joining are unauthenticated; everything else needs a token) ----
  // With a GitHub App configured, creating and joining start a GitHub sign-in ({ verify }) and finish through
  // /v1/login/poll, so the handle is the person's real GitHub username. Without one, the typed handle is used.
  const noHandle = () => new store.HttpError(400, "this server has no GitHub App, so give your GitHub username with --github");
  app.post("/v1/projects", open, async (req) => {
    const { name, handle, device } = z.object({ name: z.string(), handle: z.string().optional(), device: z.string().optional() }).parse(req.body);
    if (handle) accounts.checkHandle(handle);
    if (login.githubSignIn()) {
      await accounts.checkNewProject(name);
      return { verify: await login.startSignIn("create", { device, project: name, claimed: handle }) };
    }
    if (!handle) throw noHandle();
    return accounts.createProject(name, handle, device);
  });
  app.post("/v1/join", open, async (req) => {
    const { code, handle, device } = z.object({ code: z.string().min(10), handle: z.string().optional(), device: z.string().optional() }).parse(req.body);
    if (handle) accounts.checkHandle(handle);
    if (login.githubSignIn()) {
      const { inviteHash, project } = await accounts.checkInvite(code);
      return { project, verify: await login.startSignIn("join", { device, inviteHash, claimed: handle }) };
    }
    if (!handle) throw noHandle();
    return accounts.join(code, handle, device);
  });
  // Signing in another device with GitHub (device flow), and managing a member's devices.
  app.post("/v1/login/start", open, async (req) => {
    const { device, project } = z.object({ device: z.string().optional(), project: z.string().optional() }).parse(req.body ?? {});
    return login.startSignIn("login", { device, project });
  });
  app.post("/v1/login/poll", async (req) => {
    const { loginId } = z.object({ loginId: z.string().min(20) }).parse(req.body);
    return login.pollSignIn(loginId);
  });
  app.get("/v1/devices", async (req) => ({ devices: await accounts.listDevices(await member(req)) }));
  app.post("/v1/devices/revoke", async (req) => {
    const { device } = z.object({ device: z.string().min(1) }).parse(req.body);
    return { revoked: await accounts.revokeDevice(await member(req), device) };
  });
  app.post("/v1/logout", async (req) => { await accounts.logout(await member(req)); return { ok: true }; });
  // Delete this member's account in the project (see accounts.leave for what is kept).
  app.post("/v1/leave", async (req) => accounts.leave(await member(req)));

  app.post("/v1/invites", async (req) => accounts.createInvite(await member(req)));
  app.get("/v1/me", async (req) => accounts.me(await member(req)));
  app.get("/v1/members", async (req) => ({ members: await accounts.listMembers(await member(req)) }));

  app.post("/v1/sessions/briefing", async (req) => {
    const { sessionId } = sessionBody.parse(req.body);
    return store.briefing(await member(req), sessionId);
  });

  app.post("/v1/sessions/private", async (req) => {
    const { sessionId, private: p } = sessionBody.extend({ private: z.boolean() }).parse(req.body);
    await store.setPrivate(await member(req), sessionId, p);
    return { ok: true };
  });

  app.post("/v1/cards", async (req) => {
    const body = sessionBody.extend({ card: cardInput }).parse(req.body);
    const m = await member(req);
    const card = await store.upsertCard(m, body.sessionId, body.card as any);
    return { card, alerts: await store.takePending(body.sessionId) };
  });

  app.post("/v1/files", async (req) => {
    const { sessionId, files } = sessionBody.extend({ files: z.array(z.string()).min(1) }).parse(req.body);
    await store.touchFiles(await member(req), sessionId, files);
    return { ok: true };
  });

  app.post("/v1/check", async (req) => {
    const body = sessionBody.extend({
      files: z.array(z.string()).optional(), contracts: z.array(z.string()).optional(), goal: z.string().optional(),
    }).parse(req.body);
    return store.check(await member(req), body);
  });

  app.post("/v1/alerts", async (req) => {
    const { sessionId, tiers, all } = sessionBody.extend({
      tiers: z.array(z.enum(["info", "heads_up", "decision", "conflict"])).optional(),
      all: z.boolean().optional(),
    }).parse(req.body);
    await store.ensureSession(await member(req), sessionId);
    return { alerts: all ? await store.openAlerts(sessionId) : await store.takePending(sessionId, tiers) };
  });

  app.post("/v1/alerts/feedback", async (req) => {
    const { sessionId, alertId, feedback } = sessionBody.extend({
      alertId: z.string().uuid(), feedback: z.enum(["useful", "not_relevant", "known_fine"]),
    }).parse(req.body);
    await store.feedback(await member(req), sessionId, alertId, feedback);
    return { ok: true };
  });

  // ---- GitHub App: merged PRs and reverts become project memory ----
  app.post("/v1/github/connect", async (req) => github.startLink(await member(req)));
  app.get("/v1/github", async (req) => github.status(await member(req)));

  // Browser pages for the install flow. Errors are shown as a page, not JSON.
  const page = (title: string, text: string) =>
    `<!doctype html><meta charset="utf-8"><title>${esc(title)}</title>` +
    `<body style="font:16px/1.5 system-ui;max-width:36rem;margin:4rem auto;padding:0 1rem"><h1>${esc(title)}</h1><p>${esc(text)}</p></body>`;
  const browserError = (reply: any, err: unknown) => {
    const status = err instanceof store.HttpError ? err.status : 500;
    if (status === 500) app.log.error(err);
    return reply.code(status).type("text/html").header("set-cookie", github.clearStateCookie)
      .send(page("Couldn't connect GitHub", status === 500 ? "Something went wrong on the Concord server." : (err as Error).message));
  };
  app.get("/github/connect", async (req, reply) => {
    try {
      const { location, cookie } = await github.connectRedirect((req.query as any).state);
      return reply.header("set-cookie", cookie).redirect(location);
    } catch (e) { return browserError(reply, e); }
  });
  app.get("/github/callback", async (req, reply) => {
    const q = req.query as Record<string, string | undefined>;
    try {
      const r = await github.completeLink({
        state: github.stateFromCookie(req.headers.cookie) ?? q.state, code: q.code, installationId: q.installation_id,
      });
      return reply.type("text/html").header("set-cookie", github.clearStateCookie).send(page("GitHub connected",
        `${r.account} is connected to the Concord project "${r.project}". Merged pull requests from repositories that ` +
        `commit a .concord.json naming "${r.project}" now feed its project memory. You can close this tab.`));
    } catch (e) { return browserError(reply, e); }
  });

  // Webhooks need the exact bytes GitHub signed, so this scope keeps JSON bodies raw.
  app.register(async (scope) => {
    scope.addContentTypeParser("application/json", { parseAs: "buffer", bodyLimit: 25 * 1024 * 1024 }, (_req, body, done) => done(null, body));
    scope.post("/github/webhook", async (req, reply) => {
      const outcome = await github.handleWebhook(req.headers, req.body as Buffer);
      req.log.info({ delivery: req.headers["x-github-delivery"], ...outcome }, "github webhook");
      return reply.code(outcome.handled ? 200 : 202).send(outcome);
    });
  });

  // Project memory recorded by hand (decisions, abandoned attempts, merges from outside GitHub).
  app.post("/v1/memory", async (req) => {
    const ev = z.object({
      kind: z.enum(["merge", "revert", "decision", "abandonment"]), author: z.string().optional(),
      summary: z.string().min(5), files: z.array(z.string()).optional(), areas: z.array(z.string()).optional(),
      contractsChanged: z.array(contractChange).optional(), links: z.array(z.string()).optional(), at: z.string().optional(),
    }).parse(req.body);
    return { id: await store.addMemory(await member(req), ev as any) };
  });

  app.get("/v1/cards", async (req) => ({ cards: await store.listCards(await member(req)) }));

  // ---- web panel: what was shared about me ----
  app.post("/v1/web/link", async (req) => web.createLink(await member(req)));
  web.registerWeb(app);

  return app;
}
