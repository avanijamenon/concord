import Fastify, { type FastifyRequest } from "fastify";
import { z } from "zod";
import { CARD_STATUSES, CONTRACT_CHANGE_KINDS } from "@concord/shared";
import * as store from "./store.ts";
import * as accounts from "./accounts.ts";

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

export function buildApi() {
  const app = Fastify({ logger: { level: process.env.LOG_LEVEL ?? "info" } });

  async function member(req: FastifyRequest) {
    const token = req.headers.authorization?.replace(/^Bearer /, "");
    const m = await store.authenticate(token);
    if (!m) throw new store.HttpError(401, "unknown token");
    return m;
  }

  app.setErrorHandler((err: any, _req, reply) => {
    if (err instanceof z.ZodError) return reply.code(400).send({ error: "invalid request", issues: err.issues });
    if (err instanceof store.HttpError) return reply.code(err.status).send({ error: err.message });
    app.log.error(err);
    return reply.code(500).send({ error: "internal error" });
  });

  app.get("/health", async () => ({ ok: true, service: "concord", apiVersion: 1 }));

  // ---- accounts (project creation and joining are unauthenticated; everything else needs a token) ----
  app.post("/v1/projects", async (req) => {
    const { name, handle } = z.object({ name: z.string(), handle: z.string() }).parse(req.body);
    return accounts.createProject(name, handle);
  });
  app.post("/v1/join", async (req) => {
    const { code, handle } = z.object({ code: z.string().min(10), handle: z.string() }).parse(req.body);
    return accounts.join(code, handle);
  });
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

  // Project memory. Stand-in for the GitHub app until it exists.
  app.post("/v1/memory", async (req) => {
    const ev = z.object({
      kind: z.enum(["merge", "revert", "decision", "abandonment"]), author: z.string().optional(),
      summary: z.string().min(5), files: z.array(z.string()).optional(), areas: z.array(z.string()).optional(),
      contractsChanged: z.array(contractChange).optional(), links: z.array(z.string()).optional(), at: z.string().optional(),
    }).parse(req.body);
    return { id: await store.addMemory(await member(req), ev as any) };
  });

  app.get("/v1/cards", async (req) => ({ cards: await store.listCards(await member(req)) }));

  return app;
}
