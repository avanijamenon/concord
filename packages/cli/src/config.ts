// Where Concord finds its server, project and token.
//   Repo:  .concord.json  { "server": "https://…", "project": "acme-web" }  — committed, no secrets.
//   User:  ~/.concord/credentials.json  { "<server>": { "<project>": { token, handle, role } } }  — mode 600.
// CONCORD_TOKEN and CONCORD_URL override both (CI, tests).
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

/** An error meant for the person running the CLI: printed as one line, no stack trace. */
export class UserError extends Error {}

export const DEFAULT_SERVER = "http://127.0.0.1:4317";
export const PROJECT_FILE = ".concord.json";

export const concordHome = () => process.env.CONCORD_HOME ?? path.join(homedir(), ".concord");
const credentialsPath = () => path.join(concordHome(), "credentials.json");

export interface ProjectCredentials { token: string; handle: string; role: "admin" | "member" }
type CredentialsFile = Record<string, Record<string, ProjectCredentials>>;

export const normalizeServer = (url: string) => url.replace(/\/+$/, "");

export function readCredentials(): CredentialsFile {
  try { return JSON.parse(readFileSync(credentialsPath(), "utf8")); } catch { return {}; }
}

export function saveCredentials(server: string, project: string, creds: ProjectCredentials): void {
  const all = readCredentials();
  (all[normalizeServer(server)] ??= {})[project] = creds;
  mkdirSync(concordHome(), { recursive: true, mode: 0o700 });
  writeFileSync(credentialsPath(), JSON.stringify(all, null, 2) + "\n", { mode: 0o600 });
  chmodSync(credentialsPath(), 0o600);
}

export function removeCredentials(server: string, project?: string): boolean {
  const all = readCredentials();
  const s = normalizeServer(server);
  if (!all[s]) return false;
  if (project) { if (!all[s][project]) return false; delete all[s][project]; } else delete all[s];
  writeFileSync(credentialsPath(), JSON.stringify(all, null, 2) + "\n", { mode: 0o600 });
  return true;
}

export interface ProjectFile { server?: string; project: string }

/** The nearest .concord.json at or above `dir`. */
export function findProjectFile(dir: string): { root: string; file: ProjectFile } | null {
  for (let d = path.resolve(dir); ; d = path.dirname(d)) {
    const p = path.join(d, PROJECT_FILE);
    if (existsSync(p)) {
      try { return { root: d, file: JSON.parse(readFileSync(p, "utf8")) }; } catch { return null; }
    }
    if (d === path.dirname(d)) return null;
  }
}

export function gitRoot(dir: string): string | null {
  try { return execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim(); }
  catch { return null; }
}

export interface Context {
  root: string;
  server: string;
  project: string;
  token: string;
  handle?: string;
}

export type Resolution =
  | { ok: true; ctx: Context }
  | { ok: false; reason: "no-project" | "not-logged-in"; server?: string; project?: string };

/** Resolve everything a hook or MCP call needs for a working directory. Repos without .concord.json are left alone. */
export function resolve(cwd: string): Resolution {
  const found = findProjectFile(cwd);
  if (!found) return { ok: false, reason: "no-project" };
  const server = normalizeServer(process.env.CONCORD_URL || (found.file.server ?? DEFAULT_SERVER));
  const project = found.file.project;
  const saved = readCredentials()[server]?.[project];
  const token = process.env.CONCORD_TOKEN || saved?.token;
  if (!token) return { ok: false, reason: "not-logged-in", server, project };
  return { ok: true, ctx: { root: found.root, server, project, token, handle: saved?.handle } };
}

/** Project-relative path with forward slashes, or null if outside the project. */
export function relPath(file: string, root: string, cwd = root): string | null {
  const rel = path.relative(root, path.resolve(cwd, file));
  return rel.startsWith("..") || path.isAbsolute(rel) ? null : rel.split(path.sep).join("/");
}
