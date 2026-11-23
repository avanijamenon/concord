// `concord` — the Concord command-line tool and Claude Code connector in one binary.
import { parseArgs } from "node:util";
import { writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import path from "node:path";
import { hostname } from "node:os";
import { ApiError, request } from "./api.ts";
import {
  DEFAULT_SERVER, PROJECT_FILE, findProjectFile, gitRoot, normalizeServer, readCredentials, removeCredentials,
  resolve, saveCredentials, UserError, type ProjectCredentials,
} from "./config.ts";
import { claudeCodeStatus, removeClaudeCode, setupClaudeCode } from "./setup.ts";

export const VERSION = "0.1.0";

const HELP = `concord ${VERSION} — catch duplicated and conflicting work across your team's AI coding sessions

Getting started
  concord project create <name>                       Create a project (you become its admin)
  concord join <invite-code>                          Join a teammate's project
  concord login [--project <name>]                    Sign in on another device with GitHub
  concord init [--project <name>]                     Connect this repository to a project (writes ${PROJECT_FILE})
  concord setup claude-code [--remove]                Install the Claude Code hooks and MCP server for your user

Team
  concord invite                                      Create a one-time invite code (admins)
  concord members                                     List project members

GitHub
  concord github connect                              Install the Concord GitHub App for this project (admins)
  concord github status                               Show connected GitHub accounts and recent merges

Devices
  concord devices                                     List the devices signed in to this project
  concord devices revoke <name>                       Sign a device out of every project on this server
  concord logout [--project <name>]                   Sign this device out (all projects on this server by default)

Your data
  concord open                                        Open the page showing what Concord shares about you
  concord leave [--project <name>] [--yes]            Delete your account in a project (cards, sessions, devices)

Other
  concord status                                      Show what Concord sees from this directory

Options
  --server <url>   Concord server (default: ${PROJECT_FILE}, then $CONCORD_URL, then ${DEFAULT_SERVER})
  --device <name>  Name for this device (default: this computer's name)
  --github <user>  Your GitHub username. Servers with a GitHub App check it by GitHub sign-in; servers
                   without one need it for create and join, and mark the handle unverified

Plugin users: install the Concord plugin in Claude Code instead of running \`concord setup claude-code\`.
`;

const out = (s = "") => process.stdout.write(s + "\n");
class UsageError extends UserError {}

/** Server for account commands: --server, then the repo's .concord.json, then $CONCORD_URL, then the default. */
function serverFor(flag?: string): string {
  return normalizeServer(flag ?? findProjectFile(process.cwd())?.file.server ?? (process.env.CONCORD_URL || DEFAULT_SERVER));
}

function save(server: string, r: { project: string } & ProjectCredentials) {
  saveCredentials(server, r.project, { token: r.token, handle: r.handle, role: r.role });
}

/** Write .concord.json at the repository root (or the current directory outside git). */
function writeProjectFile(server: string, project: string): string {
  const root = gitRoot(process.cwd()) ?? process.cwd();
  const file = path.join(root, PROJECT_FILE);
  const body: Record<string, string> = { project };
  if (server !== DEFAULT_SERVER) body.server = server;
  writeFileSync(file, JSON.stringify(body, null, 2) + "\n");
  return file;
}

type Creds = { project: string } & ProjectCredentials;
type SignInStart = { loginId: string; userCode: string; verificationUri: string; interval: number; expiresIn: number };

/** A create or join either returns credentials (server without a GitHub App) or asks for GitHub sign-in first. */
async function credentialsFrom(server: string, r: Creds | { verify: SignInStart }, what: string): Promise<Creds> {
  if (!("verify" in r)) return r;
  const done = await signIn(server, r.verify, what);
  return done.projects[0];
}

async function main(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv;
  const { values: flags, positionals } = parseArgs({
    args: rest, allowPositionals: true, strict: true,
    options: {
      server: { type: "string" }, github: { type: "string" }, project: { type: "string" },
      remove: { type: "boolean" }, "no-init": { type: "boolean" }, help: { type: "boolean", short: "h" },
      device: { type: "string" }, yes: { type: "boolean", short: "y" },
    },
  });

  switch (cmd) {
    case "hook": { const { runHook } = await import("./hook.ts"); await runHook(); return 0; }
    case "mcp": { const { runMcp } = await import("./mcp.ts"); await runMcp(VERSION); return -1; }
    case undefined: case "help": case "--help": case "-h": out(HELP); return 0;
    case "--version": case "-v": case "version": out(VERSION); return 0;

    case "project": {
      const [sub, name] = positionals;
      if (sub !== "create" || !name) throw new UsageError("usage: concord project create <name>");
      const server = serverFor(flags.server);
      const r = await credentialsFrom(server, await request<Creds | { verify: SignInStart }>(server, "/v1/projects", {
        body: { name, handle: flags.github, device: deviceName(flags.device) }, timeoutMs: 15000,
      }), `create the project "${name}"`);
      save(server, r);
      out(`Created project "${r.project}" on ${server}. You are its admin (${r.handle}).`);
      if (!flags["no-init"] && gitRoot(process.cwd()) && !findProjectFile(process.cwd())) {
        out(`Connected this repository: wrote ${writeProjectFile(server, r.project)} (commit it so teammates' sessions find the project).`);
      } else {
        out(`Next: run \`concord init --project ${r.project}\` in the repository.`);
      }
      out("Then: `concord invite` for each teammate, and `concord setup claude-code` (or the Claude Code plugin) on each machine.");
      return 0;
    }

    case "join": {
      const [code] = positionals;
      if (!code) throw new UsageError("usage: concord join <invite-code>");
      const server = serverFor(flags.server);
      const started = await request<Creds | { project: string; verify: SignInStart }>(server, "/v1/join", {
        body: { code, handle: flags.github, device: deviceName(flags.device) }, timeoutMs: 15000,
      });
      const r = await credentialsFrom(server, started, `join "${started.project}"`);
      save(server, r);
      out(`Joined "${r.project}" on ${server} as ${r.handle}.`);
      const pf = findProjectFile(process.cwd());
      if (!pf && gitRoot(process.cwd())) out(`This repository isn't connected yet: \`concord init --project ${r.project}\`.`);
      out("If you haven't yet: `concord setup claude-code` (or install the Claude Code plugin).");
      return 0;
    }

    case "init": {
      const existing = findProjectFile(process.cwd());
      const server = serverFor(flags.server);
      const projects = Object.keys(readCredentials()[server] ?? {});
      const project = flags.project ?? existing?.file.project ?? (projects.length === 1 ? projects[0] : undefined);
      if (!project) {
        throw new UsageError(projects.length
          ? `you belong to several projects on ${server} (${projects.join(", ")}); pick one with --project`
          : `not signed in to any project on ${server}; run \`concord login\`, \`concord join\` or \`concord project create\` first`);
      }
      if (!projects.includes(project)) out(`Note: you are not signed in to "${project}" on ${server}; sessions here stay silent until you join it.`);
      out(`Wrote ${writeProjectFile(server, project)}. Commit it so every teammate's sessions use project "${project}".`);
      return 0;
    }

    case "invite": {
      const ctx = requireContext();
      const r = await request<{ code: string; expiresAt: string }>(ctx.server, "/v1/invites", { token: ctx.token, body: {} });
      out(`Invite code for "${ctx.project}" (single use, expires ${r.expiresAt.slice(0, 10)}):\n\n  ${r.code}\n`);
      const serverFlag = ctx.server === DEFAULT_SERVER ? "" : ` --server ${ctx.server}`;
      out(`Your teammate runs:\n\n  concord join ${r.code}${serverFlag}`);
      return 0;
    }

    case "members": {
      const ctx = requireContext();
      const r = await request<{ members: { handle: string; role: string; verified: boolean; joinedAt: string }[] }>(ctx.server, "/v1/members", { token: ctx.token });
      for (const m of r.members) out(`${m.handle.padEnd(24)} ${m.role.padEnd(7)} joined ${m.joinedAt.slice(0, 10)}${m.verified ? "" : "  (unverified GitHub username)"}`);
      return 0;
    }

    case "login": return login(serverFor(flags.server), deviceName(flags.device), flags.project);

    case "logout": {
      const server = serverFor(flags.server);
      const saved = readCredentials()[server] ?? {};
      const projects = flags.project ? [flags.project] : Object.keys(saved);
      if (!projects.some((p) => saved[p])) { out(`Not signed in to ${flags.project ? `"${flags.project}" on ` : ""}${server}.`); return 0; }
      for (const p of projects) {
        if (!saved[p]) continue;
        // Revoke the token on the server too, so a copy of the credentials file stops working. Best effort.
        const revoked = await request(server, "/v1/logout", { token: saved[p].token, body: {} }).then(() => true, () => false);
        removeCredentials(server, p);
        out(`Signed out of "${p}" on ${server}${revoked ? "" : " (couldn't reach the server, so the token was only removed from this device)"}.`);
      }
      return 0;
    }

    case "open": {
      const ctx = requireContext();
      const r = await request<{ path: string; expiresInMinutes: number }>(ctx.server, "/v1/web/link", { token: ctx.token, body: {} });
      const url = `${ctx.server}${r.path}`;
      out(`Opening what Concord shares about you in "${ctx.project}". If the browser doesn't open, visit this link`);
      out(`(it works once, for ${r.expiresInMinutes} minutes):\n  ${url}`);
      openBrowser(url);
      return 0;
    }

    case "leave": {
      let server: string, project: string, token: string;
      if (flags.project) {
        server = serverFor(flags.server);
        const c = readCredentials()[server]?.[flags.project];
        if (!c) throw new UsageError(`not signed in to "${flags.project}" on ${server}`);
        ({ token } = c); project = flags.project;
      } else {
        const ctx = requireContext();
        ({ server, project, token } = ctx);
      }
      if (!flags.yes) {
        if (!process.stdin.isTTY) throw new UsageError("pass --yes to confirm when not running interactively");
        out(`This deletes your account in "${project}" on ${server}: your work cards, sessions, devices and alerts.`);
        out(`Merged work you authored stays in the project's memory, shown as "former member".`);
        const answer = await ask(`Type the project name to confirm: `);
        if (answer.trim() !== project) { out("Not deleted."); return 1; }
      }
      const r = await request<{ projectDeleted: boolean; newAdmin: string | null }>(server, "/v1/leave", { token, body: {} });
      removeCredentials(server, project);
      out(r.projectDeleted
        ? `You were the last member, so "${project}" was deleted.`
        : `You left "${project}". Your account and its data were deleted.${r.newAdmin ? ` ${r.newAdmin} is now the project admin.` : ""}`);
      return 0;
    }

    case "devices": {
      if (positionals[0] === "revoke") {
        const which = positionals.slice(1).join(" ");
        if (!which) throw new UsageError("usage: concord devices revoke <device name or id>");
        const server = requireContext().server;
        let total = 0;
        for (const [project, c] of Object.entries(readCredentials()[server] ?? {})) {
          const r = await request<{ revoked: number }>(server, "/v1/devices/revoke", { token: c.token, body: { device: which } }).catch(() => ({ revoked: 0 }));
          if (r.revoked) out(`Signed "${which}" out of "${project}".`);
          total += r.revoked;
        }
        if (!total) out(`No device called "${which}" is signed in to your projects on ${server}.`);
        return 0;
      }
      if (positionals.length) throw new UsageError("usage: concord devices | concord devices revoke <device name or id>");
      const ctx = requireContext();
      const r = await request<{ devices: { id: string; device: string; createdAt: string; lastUsedAt: string | null; current: boolean }[] }>(
        ctx.server, "/v1/devices", { token: ctx.token });
      out(`Devices signed in to "${ctx.project}" as ${ctx.handle ?? "you"}:`);
      for (const d of r.devices) {
        out(`  ${d.device.padEnd(28)} ${d.id.slice(0, 8)}  signed in ${d.createdAt.slice(0, 10)}  last used ${d.lastUsedAt ? d.lastUsedAt.slice(0, 10) : "never"}${d.current ? "  (this device)" : ""}`);
      }
      return 0;
    }

    case "status": return status();

    case "github": {
      const ctx = requireContext();
      if (positionals[0] === "connect") {
        const r = await request<{ url: string; app: string; expiresAt: string }>(ctx.server, "/v1/github/connect", { token: ctx.token, body: {} });
        out(`Connect GitHub to "${ctx.project}": open this link (valid for 15 minutes, single use)\n\n  ${r.url}\n`);
        out(`Install the "${r.app}" app on the account that owns your repositories and pick the repos to include.`);
        out(`Merges then count for "${ctx.project}" from every repo whose default branch has a ${PROJECT_FILE} naming it.`);
        openBrowser(r.url);
        return 0;
      }
      if (positionals[0] === "status") {
        const r = await request<{
          configured: boolean; app: string | null; appUrl: string | null;
          installations: { account: string; linkedBy: string; at: string }[];
          recent: { kind: string; author: string; summary: string; at: string; reverted: boolean }[];
        }>(ctx.server, "/v1/github", { token: ctx.token });
        if (!r.configured) { out(`This server has no GitHub App configured.`); return 0; }
        out(`GitHub App:   ${r.app} (${r.appUrl})`);
        if (!r.installations.length) out(`Connected:    none yet (an admin runs \`concord github connect\`)`);
        for (const i of r.installations) out(`Connected:    ${i.account} (by ${i.linkedBy}, ${i.at.slice(0, 10)})`);
        if (r.recent.length) out(`Recent:`);
        for (const e of r.recent) out(`  ${e.at.slice(0, 10)} ${e.kind.padEnd(6)} ${e.author.padEnd(16)} ${e.summary}${e.reverted ? " [reverted]" : ""}`);
        return 0;
      }
      throw new UsageError("usage: concord github connect | concord github status");
    }

    case "setup": {
      if (positionals[0] !== "claude-code") throw new UsageError("usage: concord setup claude-code [--remove]");
      if (flags.remove) { for (const line of removeClaudeCode()) out(line); return 0; }
      for (const line of setupClaudeCode()) out(line);
      return 0;
    }

    default:
      throw new UsageError(`unknown command "${cmd}". Run \`concord help\`.`);
  }
}

const deviceName = (flag?: string) => flag ?? hostname().replace(/\.local$/, "");

/** Sign this device in with GitHub: the server runs GitHub's device flow and issues a token per project. */
/** Run a GitHub sign-in the server started: show the code, then wait until it's approved on GitHub. */
async function signIn(server: string, start: SignInStart, what: string): Promise<{ github: string; projects: Creds[] }> {
  out(`To ${what}, sign in with GitHub:\n\n  1. Open ${start.verificationUri}\n  2. Enter the code  ${start.userCode}\n`);
  out("Waiting for you to approve it on GitHub…");
  openBrowser(start.verificationUri);
  const deadline = Date.now() + start.expiresIn * 1000;
  let wait = start.interval;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, wait * 1000));
    const r = await request<{ status: "pending"; interval: number } | { status: "ok"; github: string; projects: Creds[] }>(
      server, "/v1/login/poll", { body: { loginId: start.loginId }, timeoutMs: 15000 });
    if (r.status === "pending") { wait = r.interval; continue; }
    return r;
  }
  throw new UserError("the sign-in code expired before it was approved; run the command again");
}

/** Sign this device in with GitHub: a token for each project the GitHub user is a member of. */
async function login(server: string, device: string, project?: string): Promise<number> {
  const start = await request<SignInStart>(server, "/v1/login/start", { body: { device, project }, timeoutMs: 15000 });
  const r = await signIn(server, start, `sign "${device}" in to Concord at ${server}`);
  for (const p of r.projects) save(server, p);
  out(`Signed in as ${r.github} on "${device}": ${r.projects.map((p) => `${p.project} (${p.role})`).join(", ")}.`);
  const pf = findProjectFile(process.cwd());
  if (pf && !r.projects.some((p) => p.project === pf.file.project)) {
    out(`Note: this repository uses "${pf.file.project}", which ${r.github} isn't a member of. Ask its admin for an invite.`);
  }
  if (claudeCodeStatus().startsWith("not set up")) out("If you haven't yet: `concord setup claude-code` (or install the Claude Code plugin).");
  return 0;
}

/** Best effort: open a URL in the default browser. The URL is printed too, so failure doesn't matter. */
function openBrowser(url: string) {
  if (process.env.CONCORD_NO_BROWSER || !process.stdout.isTTY) return;
  const [cmd, args] = process.platform === "darwin" ? ["open", [url]]
    : process.platform === "win32" ? ["cmd", ["/c", "start", "", url]] : ["xdg-open", [url]];
  try { spawn(cmd, args as string[], { stdio: "ignore", detached: true }).on("error", () => {}).unref(); } catch {}
}

async function ask(question: string): Promise<string> {
  const { createInterface } = await import("node:readline/promises");
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try { return await rl.question(question); } finally { rl.close(); }
}

function requireContext() {
  const r = resolve(process.cwd());
  if (r.ok) return r.ctx;
  throw new UsageError(r.reason === "no-project"
    ? `this directory isn't connected to a Concord project (no ${PROJECT_FILE}); run \`concord init\``
    : `not signed in to "${r.project}" on ${r.server}; run \`concord login\` (already a member) or \`concord join <invite-code>\``);
}

async function status(): Promise<number> {
  const pf = findProjectFile(process.cwd());
  const r = resolve(process.cwd());
  out(`concord ${VERSION}`);
  out(`Repository:   ${pf ? `${pf.root} → project "${pf.file.project}"` : `not connected (no ${PROJECT_FILE})`}`);
  if (r.ok || r.reason === "not-logged-in") {
    const server = r.ok ? r.ctx.server : r.server!;
    out(`Server:       ${server}`);
    if (!r.ok) out(`Signed in:    no — run \`concord login\` (already a member) or \`concord join <invite-code>\``);
    else {
      try {
        const me = await request<{ project: string; handle: string; role: string }>(server, "/v1/me", { token: r.ctx.token });
        out(`Signed in:    ${me.handle} (${me.role}) in "${me.project}"${process.env.CONCORD_TOKEN ? " via CONCORD_TOKEN" : ""}`);
      } catch (e) {
        out(`Signed in:    ${e instanceof ApiError && e.status === 401 ? "token rejected (signed out or revoked) — run `concord login`" : `server unreachable (${(e as Error).message})`}`);
      }
    }
  }
  const saved = readCredentials();
  const count = Object.values(saved).reduce((n, p) => n + Object.keys(p).length, 0);
  out(`Credentials:  ${count} project(s) saved`);
  out(`Claude Code:  ${claudeCodeStatus()}`);
  return 0;
}

main(process.argv.slice(2)).then(
  (code) => { if (code >= 0) process.exitCode = code; },
  (err) => {
    if (err instanceof UserError || err instanceof ApiError || (err as any)?.code === "ERR_PARSE_ARGS_UNKNOWN_OPTION") {
      process.stderr.write(`concord: ${err.message}\n`);
      process.exitCode = 2;
    } else {
      process.stderr.write(`concord: unexpected error: ${(err as Error).stack ?? err}\n`);
      process.exitCode = 1;
    }
  },
);
