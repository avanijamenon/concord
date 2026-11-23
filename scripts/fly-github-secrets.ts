// Load a registered GitHub App's credentials into the Fly app as secrets, without printing them.
//
//   npx tsx scripts/fly-github-secrets.ts .concord-local/github-app.prod.json [--app <fly app>]
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { parseArgs } from "node:util";

const { values: a, positionals } = parseArgs({ allowPositionals: true, options: { app: { type: "string" } } });
if (!positionals[0]) { console.error("usage: npx tsx scripts/fly-github-secrets.ts <github-app.json> [--app <fly app>]"); process.exit(2); }
const g = JSON.parse(readFileSync(positionals[0], "utf8"));
const secrets = {
  GITHUB_APP_ID: String(g.id), GITHUB_APP_SLUG: g.slug, GITHUB_CLIENT_ID: g.client_id,
  GITHUB_CLIENT_SECRET: g.client_secret, GITHUB_WEBHOOK_SECRET: g.webhook_secret, GITHUB_PRIVATE_KEY: g.pem,
};
const missing = Object.entries(secrets).filter(([, v]) => !v).map(([k]) => k);
if (missing.length) { console.error(`missing in ${positionals[0]}: ${missing.join(", ")}`); process.exit(1); }
// `fly secrets import` reads NAME=VALUE lines from stdin. The key's newlines are sent as literal "\n", which the
// server turns back into newlines (see githubConfig), so every value stays on one line.
const input = Object.entries(secrets).map(([k, v]) => `${k}=${v.trim().replace(/\r?\n/g, "\\n")}`).join("\n") + "\n";
const r = spawnSync("fly", ["secrets", "import", ...(a.app ? ["--app", a.app] : [])], { input, stdio: ["pipe", "inherit", "inherit"] });
if (r.error) { console.error(`couldn't run fly: ${r.error.message}`); process.exit(1); }
process.exit(r.status ?? 1);
