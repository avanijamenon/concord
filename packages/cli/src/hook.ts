// Claude Code hook entry point: `concord-hook` reads the hook event JSON on stdin.
// Only derived data leaves: session id, repo-relative file paths. Never the prompt or transcript.
import type { AlertView, Briefing, CheckResult } from "@concord/shared";
import { call } from "./api.ts";
import { relPath, resolve, type Context } from "./config.ts";
import { formatAlerts, formatBriefing, formatCheck, guidance } from "./format.ts";

interface HookInput {
  session_id: string;
  cwd: string;
  hook_event_name: string;
  source?: string;
  tool_name?: string;
  tool_input?: Record<string, any>;
  stop_hook_active?: boolean;
}

const EDIT_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);

function editedFiles(ctx: Context, h: HookInput): string[] {
  if (!h.tool_name || !EDIT_TOOLS.has(h.tool_name)) return [];
  const p = h.tool_input?.file_path ?? h.tool_input?.notebook_path;
  const rel = typeof p === "string" ? relPath(p, ctx.root, h.cwd) : null;
  return rel ? [rel] : [];
}

function context(event: string, text: string) {
  if (!text.trim()) return;
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: event, additionalContext: text } }));
}

async function handle(ctx: Context, h: HookInput): Promise<void> {
  const sessionId = h.session_id;
  switch (h.hook_event_name) {
    case "SessionStart": {
      const b = await call<Briefing>(ctx, "/v1/sessions/briefing", { sessionId });
      context("SessionStart", `${guidance(sessionId)}\n\n${formatBriefing(b)}`);
      return;
    }
    case "UserPromptSubmit": {
      // Without a local summarizer, the agent keeps the card current; this only reminds and delivers alerts.
      const b = await call<Briefing>(ctx, "/v1/sessions/briefing", { sessionId });
      const lines = [formatAlerts(b.pendingAlerts)];
      lines.push(b.hasCard
        ? `Concord: if this request changes the session's goal or plan, the work card (session_id "${sessionId}") is due for an update.`
        : `Concord: this session (session_id "${sessionId}") has no work card yet; concord_check and concord_update_card apply once the goal is clear.`);
      context("UserPromptSubmit", lines.filter(Boolean).join("\n"));
      return;
    }
    case "PreToolUse": {
      const files = editedFiles(ctx, h);
      if (!files.length) return;
      const r = await call<CheckResult>(ctx, "/v1/check", { sessionId, files });
      context("PreToolUse", formatCheck(r));
      return;
    }
    case "PostToolUse": {
      const files = editedFiles(ctx, h);
      if (!files.length) return;
      await call(ctx, "/v1/files", { sessionId, files });
      const { alerts } = await call<{ alerts: AlertView[] }>(ctx, "/v1/alerts", { sessionId });
      context("PostToolUse", formatAlerts(alerts));
      return;
    }
    case "Stop": {
      // Decision/conflict alerts from the background judge are raised before the turn ends.
      if (h.stop_hook_active) return;
      const { alerts } = await call<{ alerts: AlertView[] }>(ctx, "/v1/alerts", { sessionId, tiers: ["decision", "conflict"] });
      if (alerts.length) {
        process.stdout.write(JSON.stringify({
          decision: "block",
          reason: `${formatAlerts(alerts)}\nThese Concord alerts need the person's input; summarize them for the person before ending the turn.`,
        }));
      }
      return;
    }
  }
}

export async function runHook(): Promise<void> {
  let raw = "";
  for await (const chunk of process.stdin) raw += chunk;
  try {
    const h: HookInput = JSON.parse(raw);
    const r = resolve(h.cwd);
    if (r.ok) await handle(r.ctx, h);
    else if (r.reason === "not-logged-in" && h.hook_event_name === "SessionStart") {
      // Tell the person once per session why Concord is silent; repos without .concord.json stay untouched.
      context("SessionStart", `This repository uses Concord (project "${r.project}" on ${r.server}), but this machine is not signed in to it, so Concord is inactive for this session. The person can run \`concord login\` (if already a member) or \`concord join <invite-code>\` to enable it.`);
    }
  } catch (err) {
    // Fail open: never block the session because Concord is down.
    process.stderr.write(`concord: ${(err as Error).message}\n`);
  }
}
