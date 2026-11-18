// `concord setup claude-code`: installs Concord's hooks into the user's Claude Code settings and registers
// the MCP server at user scope. Both are inert in repositories without a .concord.json.
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { UserError } from "./config.ts";

const EVENTS: { event: string; matcher?: string }[] = [
  { event: "SessionStart" },
  { event: "UserPromptSubmit" },
  { event: "PreToolUse", matcher: "Edit|Write|MultiEdit|NotebookEdit" },
  { event: "PostToolUse", matcher: "Edit|Write|MultiEdit|NotebookEdit" },
  { event: "Stop" },
];

const claudeDir = () => process.env.CLAUDE_CONFIG_DIR ?? path.join(homedir(), ".claude");
const settingsPath = () => path.join(claudeDir(), "settings.json");

/** Path of this very binary, so hooks keep working wherever concord is installed. */
function selfPath(): string {
  const self = fileURLToPath(import.meta.url);
  if (!self.endsWith(".mjs") && !self.endsWith(".js")) {
    throw new UserError("setup must run from the built CLI (npm run build, then dist/concord.mjs)");
  }
  return self;
}

const isOurs = (h: any) => typeof h?.command === "string" && /concord(\.mjs")?\s+hook$/.test(h.command);

function readSettings(): any {
  if (!existsSync(settingsPath())) return {};
  const raw = readFileSync(settingsPath(), "utf8");
  try { return raw.trim() ? JSON.parse(raw) : {}; } catch {
    throw new UserError(`${settingsPath()} isn't valid JSON; fix it before running setup (nothing was changed)`);
  }
}

/** Remove Concord's hook handlers, dropping matcher groups and events that become empty. */
function stripOurs(settings: any): number {
  let removed = 0;
  for (const event of Object.keys(settings.hooks ?? {})) {
    settings.hooks[event] = (settings.hooks[event] as any[]).map((group) => {
      const kept = (group.hooks ?? []).filter((h: any) => !isOurs(h));
      removed += (group.hooks ?? []).length - kept.length;
      return { ...group, hooks: kept };
    }).filter((g) => g.hooks.length);
    if (!settings.hooks[event].length) delete settings.hooks[event];
  }
  if (settings.hooks && !Object.keys(settings.hooks).length) delete settings.hooks;
  return removed;
}

function writeSettings(settings: any) {
  mkdirSync(claudeDir(), { recursive: true });
  const backup = `${settingsPath()}.concord-backup`;
  if (existsSync(settingsPath()) && !existsSync(backup)) copyFileSync(settingsPath(), backup);
  writeFileSync(settingsPath(), JSON.stringify(settings, null, 2) + "\n");
}

function claudeCli(args: string[]): { ok: boolean; output: string } {
  try {
    return { ok: true, output: execFileSync("claude", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }) };
  } catch (e: any) {
    return { ok: false, output: `${e.stdout ?? ""}${e.stderr ?? e.message}` };
  }
}

export function setupClaudeCode(): string[] {
  const self = selfPath();
  const cmd = `node "${self}"`;
  const settings = readSettings();
  stripOurs(settings);
  settings.hooks ??= {};
  for (const { event, matcher } of EVENTS) {
    (settings.hooks[event] ??= []).push({
      ...(matcher ? { matcher } : {}),
      hooks: [{ type: "command", command: `${cmd} hook`, timeout: 10 }],
    });
  }
  writeSettings(settings);
  const lines = [`Installed Concord hooks in ${settingsPath()}.`];

  claudeCli(["mcp", "remove", "concord", "--scope", "user"]);
  const add = claudeCli(["mcp", "add", "--scope", "user", "concord", "--", "node", self, "mcp"]);
  lines.push(add.ok
    ? "Registered the Concord MCP server for your user."
    : `Could not register the MCP server automatically (${add.output.trim().split("\n")[0]}). Run:\n  claude mcp add --scope user concord -- ${cmd} mcp`);
  lines.push("Concord only activates in repositories with a .concord.json; restart running Claude Code sessions to pick it up.");
  return lines;
}

export function removeClaudeCode(): string[] {
  const settings = readSettings();
  const removed = stripOurs(settings);
  if (removed) writeSettings(settings);
  const mcp = claudeCli(["mcp", "remove", "concord", "--scope", "user"]);
  return [
    removed ? `Removed ${removed} Concord hook(s) from ${settingsPath()}.` : "No Concord hooks were installed.",
    mcp.ok ? "Unregistered the Concord MCP server." : "No user-scope Concord MCP server was registered.",
  ];
}

export function claudeCodeStatus(): string {
  try {
    const settings = readSettings();
    const n = Object.values(settings.hooks ?? {}).flat().flatMap((g: any) => g.hooks ?? []).filter(isOurs).length;
    return n ? `hooks installed for your user (${n}/${EVENTS.length})` : "not set up via `concord setup claude-code` (the Claude Code plugin may be in use)";
  } catch (e) {
    return (e as Error).message;
  }
}
