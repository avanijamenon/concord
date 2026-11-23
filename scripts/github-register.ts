// Register a Concord GitHub App with GitHub's manifest flow, and save its credentials for the server.
//
//   npm run github:register -- --webhook-url <public url> [--server <url>] [--name <app name>] [--org <org>] [--public]
//
// --webhook-url  Where GitHub delivers events. Must be reachable from the internet: the hosted server's
//                /github/webhook, or a forwarding channel (e.g. smee.io) in development.
// --server       Where browsers reach the Concord server, for the install callback (default http://127.0.0.1:4317).
//                A localhost address works here, because it's only a browser redirect.
// --public       Let other GitHub accounts install the app (needed for teams beyond your own account or org).
// --out          Where to save the credentials (default .concord-local/github-app.json). For a hosted server,
//                save elsewhere (e.g. .concord-local/github-app.prod.json) and load it with scripts/fly-github-secrets.ts.
//
// Writes .concord-local/github-app.json (mode 600), which the server reads in development. In production,
// set GITHUB_APP_ID, GITHUB_APP_SLUG, GITHUB_CLIENT_ID, GITHUB_CLIENT_SECRET, GITHUB_WEBHOOK_SECRET and
// GITHUB_PRIVATE_KEY from the same values instead.
import { createServer } from "node:http";
import { mkdirSync, writeFileSync, existsSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { parseArgs } from "node:util";
import { exec } from "node:child_process";

const { values: a } = parseArgs({
  options: {
    "webhook-url": { type: "string" }, server: { type: "string" }, name: { type: "string" },
    org: { type: "string" }, public: { type: "boolean" }, force: { type: "boolean" }, out: { type: "string" },
  },
});
const out = a.out ? new URL(a.out, `file://${process.cwd()}/`) : new URL("../.concord-local/github-app.json", import.meta.url);
if (!a["webhook-url"]) { console.error("--webhook-url <public url> is required (see the header of this script)"); process.exit(2); }
if (existsSync(out) && !a.force) { console.error(`${out.pathname} already exists; pass --force to register another app`); process.exit(2); }

const server = (a.server ?? "http://127.0.0.1:4317").replace(/\/+$/, "");
const port = 4319;
const state = randomBytes(16).toString("hex");
const manifest = {
  name: a.name ?? `Concord ${randomBytes(2).toString("hex")}`,
  url: "https://github.com/avanijamenon/concord",
  description: "Records merged pull requests and reverts as project memory for Concord, so teammates' AI coding sessions hear about work that already landed.",
  hook_attributes: { url: a["webhook-url"], active: true },
  redirect_url: `http://127.0.0.1:${port}/done`,
  callback_urls: [`${server}/github/callback`],
  request_oauth_on_install: true,
  setup_on_update: true,
  public: !!a.public,
  // contents:read is only used to read .concord.json on the default branch; pull_requests:read lists a PR's files.
  default_permissions: { contents: "read", pull_requests: "read", metadata: "read" },
  default_events: ["pull_request"],
};
const target = a.org
  ? `https://github.com/organizations/${encodeURIComponent(a.org)}/settings/apps/new?state=${state}`
  : `https://github.com/settings/apps/new?state=${state}`;
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");

const http = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);
  if (url.pathname === "/") {
    res.writeHead(200, { "content-type": "text/html" }).end(
      `<!doctype html><form id="f" method="post" action="${esc(target)}">` +
      `<input type="hidden" name="manifest" value="${esc(JSON.stringify(manifest))}"></form>` +
      `<p>Sending you to GitHub…</p><script>document.getElementById("f").submit()</script>`);
    return;
  }
  if (url.pathname === "/done") {
    if (url.searchParams.get("state") !== state) { res.writeHead(400).end("state mismatch"); return; }
    const r = await fetch(`https://api.github.com/app-manifests/${url.searchParams.get("code")}/conversions`, {
      method: "POST", headers: { accept: "application/vnd.github+json", "user-agent": "concord-register" },
    });
    if (!r.ok) { res.writeHead(502).end(`GitHub refused the conversion: ${r.status}`); console.error(await r.text()); process.exit(1); }
    const app = await r.json() as Record<string, unknown>;
    const keep = Object.fromEntries(["id", "slug", "name", "html_url", "client_id", "client_secret", "webhook_secret", "pem"].map((k) => [k, app[k]]));
    mkdirSync(new URL(".", out), { recursive: true });
    writeFileSync(out, JSON.stringify(keep, null, 2) + "\n", { mode: 0o600 });
    res.writeHead(200, { "content-type": "text/html" }).end(`<p>Registered <b>${esc(String(app.name))}</b>. You can close this tab.</p>`);
    console.log(`Registered GitHub App "${app.name}" (${app.html_url}).`);
    console.log(`Saved credentials to ${out.pathname}. Restart the Concord server to pick them up.`);
    http.close();
    return;
  }
  res.writeHead(404).end();
});

http.listen(port, "127.0.0.1", () => {
  const start = `http://127.0.0.1:${port}/`;
  console.log(`Open ${start} to create the app on GitHub (it should open automatically).`);
  if (process.platform === "darwin") exec(`open ${start}`);
});
