import type { AlertView, Briefing, CheckResult } from "@concord/shared";

const LABEL = { info: "INFO", heads_up: "HEADS-UP", decision: "DECISION", conflict: "CONFLICT" } as const;

export function formatAlerts(alerts: AlertView[]): string {
  return alerts.map((a) =>
    `[Concord ${LABEL[a.tier]}] ${a.message} (alert ${a.id}; confidence ${a.confidence.toFixed(2)})`).join("\n");
}

/**
 * Claude Code names MCP tools after the server's origin: `mcp__concord__…` when registered by
 * `concord setup claude-code`, `mcp__plugin_concord_concord__…` when it comes from the plugin.
 */
export function toolPrefix(fromPlugin = !!process.env.CLAUDE_PLUGIN_ROOT): string {
  return fromPlugin ? "mcp__plugin_concord_concord__" : "mcp__concord__";
}

export function guidance(sessionId: string, prefix = toolPrefix()): string {
  const t = (name: string) => `${prefix}${name}`;
  return [
    `Concord session id: ${sessionId}.`,
    `Concord shares a short work card for this session with teammates (never the conversation), and warns about overlapping or conflicting work.`,
    `Concord's tools: ${["concord_check", "concord_update_card", "concord_alerts", "concord_feedback", "concord_briefing"].map(t).join(", ")}. If they are deferred, ToolSearch with "select:${t("concord_check")},${t("concord_update_card")}" loads them.`,
    `The work card is written by calling the concord_update_card tool with session_id "${sessionId}": goal in one or two neutral sentences (describe the work; do not quote the user), areas, files, contracts used (APIs, schema fields, shared types, config such as "Order.total" or "auth:jwt") and contracts changed with their kind (add/modify/rename/remove/replace). It is expected once the goal is clear, and again when the plan or status changes.`,
    `concord_check with a goal shows existing or merged work that looks similar, before code is written.`,
    `Alert tiers: INFO and HEADS-UP are for the agent to take into account quietly. DECISION and CONFLICT are meant to be raised with the person before continuing. Feedback on an alert goes through concord_feedback.`,
  ].join("\n");
}

export function formatBriefing(b: Briefing): string {
  const lines: string[] = [];
  if (b.activeEfforts.length) {
    lines.push("Active efforts in this project:");
    for (const e of b.activeEfforts) lines.push(`- ${e.mine ? "you (another session)" : e.author} [${e.status}] ${e.goal}${e.areas.length ? ` — ${e.areas.join(", ")}` : ""}`);
  } else lines.push("No other active efforts in this project.");
  if (b.recentMerges.length) {
    lines.push("Recently merged:");
    for (const m of b.recentMerges) lines.push(`- ${m.summary}${m.areas.length ? ` — ${m.areas.join(", ")}` : ""} (${m.at.slice(0, 10)})`);
  }
  if (b.pendingAlerts.length) lines.push(formatAlerts(b.pendingAlerts));
  if (!b.hasCard) lines.push("This session has no work card yet.");
  return lines.join("\n");
}

export function formatCheck(r: CheckResult): string {
  const lines: string[] = [];
  for (const c of r.claims) lines.push(`${c.author} is actively working on the same files/areas (${c.overlap.join(", ")}): ${c.goal}`);
  for (const c of r.contractChanges) lines.push(`${c.author} is changing ${c.contract.name} (${c.contract.kind}${c.contract.to ? ` → ${c.contract.to}` : ""}), status ${c.status}.`);
  for (const mg of r.recentMerges) lines.push(`${mg.author} merged a change to ${mg.files.join(", ")} on ${mg.at.slice(0, 10)}: "${mg.summary}". This edit may duplicate or build on it; if the session's goal overlaps, concord_check with the goal gives a full comparison.`);
  for (const s of r.similar) lines.push(`Similar ${s.kind === "memory" ? "merged work" : "active work"} by ${s.author} (similarity ${s.similarity}): ${s.goal}`);
  if (r.pendingAlerts.length) lines.push(formatAlerts(r.pendingAlerts));
  return lines.join("\n");
}
