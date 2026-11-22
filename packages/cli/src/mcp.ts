// Concord MCP server (stdio), one per agent session. Tools take the session id the SessionStart briefing gives.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { CARD_STATUSES, CONTRACT_CHANGE_KINDS, type AlertView, type Briefing, type CheckResult, type WorkCard } from "@concord/shared";
import { call } from "./api.ts";
import { relPath, resolve, type Context } from "./config.ts";
import { formatAlerts, formatBriefing, formatCheck } from "./format.ts";

export async function runMcp(version: string): Promise<void> {
const cwd = process.env.CLAUDE_PROJECT_DIR ?? process.cwd();
const server = new McpServer({ name: "concord", version });
const sessionId = z.string().describe("This session's Concord session id, from the SessionStart briefing.");
let ctx: Context;
const paths = (files: string[]) => files.map((f) => relPath(f, ctx.root, cwd)).filter((f): f is string => !!f);

const text = (t: string) => ({ content: [{ type: "text" as const, text: t || "Nothing to report." }] });
async function safe(fn: () => Promise<string>) {
  // Resolved per call so `concord join` / `concord init` take effect without restarting the session.
  const r = resolve(cwd);
  if (!r.ok) {
    return { ...text(r.reason === "no-project"
      ? "This repository is not set up for Concord (no .concord.json). `concord init` sets it up."
      : `Not signed in to Concord project "${r.project}" on ${r.server}. \`concord login\` (already a member) or \`concord join <invite-code>\` signs in.`), isError: true };
  }
  ctx = r.ctx;
  try { return text(await fn()); } catch (e) { return { ...text(`Concord unavailable: ${(e as Error).message}`), isError: true }; }
}

server.registerTool("concord_briefing", {
  description: "Active teammate efforts, recent merges and pending Concord alerts for this project.",
  inputSchema: { session_id: sessionId },
}, ({ session_id }) => safe(async () => formatBriefing(await call<Briefing>(ctx, "/v1/sessions/briefing", { sessionId: session_id }))));

server.registerTool("concord_check", {
  description: "Check a goal, files or shared contracts against teammates' active work and recently merged work, before writing code.",
  inputSchema: {
    session_id: sessionId,
    goal: z.string().optional().describe("Neutral one-sentence description of the intended work."),
    files: z.array(z.string()).optional(),
    contracts: z.array(z.string()).optional().describe('Shared contracts, e.g. "Order.total", "POST /api/login", "auth:jwt".'),
  },
}, ({ session_id, goal, files, contracts }) => safe(async () => {
  const r = await call<CheckResult>(ctx, "/v1/check", { sessionId: session_id, goal, files: files && paths(files), contracts }, 5000);
  return formatCheck(r) || "No overlapping work found.";
}));

server.registerTool("concord_update_card", {
  description: "Create or update this session's work card: the only thing teammates see about this session. Use neutral words; never quote the person.",
  inputSchema: {
    session_id: sessionId,
    goal: z.string().describe("One or two neutral sentences describing the work."),
    areas: z.array(z.string()).default([]).describe('Directories or modules, e.g. "src/billing".'),
    files: z.array(z.string()).default([]),
    contracts_used: z.array(z.string()).default([]),
    contracts_changed: z.array(z.object({
      name: z.string(), kind: z.enum(CONTRACT_CHANGE_KINDS as [string, ...string[]]), to: z.string().optional(),
    })).default([]),
    status: z.enum(CARD_STATUSES as [string, ...string[]]).default("exploring"),
  },
}, (a) => safe(async () => {
  const { card, alerts } = await call<{ card: WorkCard; alerts: AlertView[] }>(ctx, "/v1/cards", {
    sessionId: a.session_id,
    card: { goal: a.goal, areas: a.areas, files: paths(a.files), contractsUsed: a.contracts_used, contractsChanged: a.contracts_changed, status: a.status },
  }, 10000);
  return [`Work card shared (${card.status}): ${card.goal}`, formatAlerts(alerts)].filter(Boolean).join("\n");
}));

server.registerTool("concord_alerts", {
  description: "Concord alerts for this session. By default only new ones; all=true lists every open alert.",
  inputSchema: { session_id: sessionId, all: z.boolean().default(false) },
}, ({ session_id, all }) => safe(async () => {
  const { alerts } = await call<{ alerts: AlertView[] }>(ctx, "/v1/alerts", { sessionId: session_id, all });
  return formatAlerts(alerts) || "No alerts.";
}));

server.registerTool("concord_feedback", {
  description: "Record whether a Concord alert was useful. Tunes alert thresholds for the team.",
  inputSchema: {
    session_id: sessionId,
    alert_id: z.string(),
    feedback: z.enum(["useful", "not_relevant", "known_fine"]),
  },
}, ({ session_id, alert_id, feedback }) => safe(async () => {
  await call(ctx, "/v1/alerts/feedback", { sessionId: session_id, alertId: alert_id, feedback });
  return "Feedback recorded.";
}));

await server.connect(new StdioServerTransport());
}
