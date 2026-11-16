// HTTP client for the Concord server. Fails open: if Concord is unreachable, the session carries on.
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";

export const CONCORD_URL = process.env.CONCORD_URL ?? "http://127.0.0.1:4317";
export const CONCORD_TOKEN = process.env.CONCORD_TOKEN;

export async function call<T>(route: string, body?: unknown, timeoutMs = 2000): Promise<T> {
  if (!CONCORD_TOKEN) throw new Error("CONCORD_TOKEN is not set");
  const res = await fetch(`${CONCORD_URL}${route}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${CONCORD_TOKEN}` },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Concord ${route} → ${res.status}: ${(json as any).error ?? res.statusText}`);
  return json as T;
}

const roots = new Map<string, string>();
/**
 * The Concord project root for a working directory: CONCORD_ROOT, else the nearest directory
 * holding a .concord.json marker, else the git root, else the directory itself.
 */
export function repoRoot(cwd: string): string {
  if (!roots.has(cwd)) {
    let root = process.env.CONCORD_ROOT;
    for (let d = path.resolve(cwd); !root; d = path.dirname(d)) {
      if (existsSync(path.join(d, ".concord.json"))) root = d;
      if (d === path.dirname(d)) break;
    }
    if (!root) {
      try { root = execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd, encoding: "utf8" }).trim(); } catch { root = cwd; }
    }
    roots.set(cwd, root);
  }
  return roots.get(cwd)!;
}

/** Repo-relative path, so teammates' cards compare on the same names. Outside the repo → null. */
export function relPath(file: string, cwd: string): string | null {
  const root = repoRoot(cwd);
  const rel = path.relative(root, path.resolve(cwd, file));
  return rel.startsWith("..") || path.isAbsolute(rel) ? null : rel.split(path.sep).join("/");
}
