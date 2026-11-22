// Dev fixture: the "demo" project with members ana (admin), ben, cara, dev. Raw tokens are written to
// .concord-local/tokens.json (gitignored) for the e2e replay; the server keeps only their hashes.
import { mkdir, writeFile } from "node:fs/promises";
import { pool } from "./pool.ts";
import { hashSecret, newToken } from "../secrets.ts";

const root = new URL("../../../../", import.meta.url);
const members = ["ana", "ben", "cara", "dev"];
await pool.query("delete from projects where name = 'demo'");
const { rows: [p] } = await pool.query("insert into projects (name) values ('demo') returning id");
const tokens: Record<string, string> = {};
for (const handle of members) {
  tokens[handle] = newToken();
  const { rows: [m] } = await pool.query("insert into members (project_id, handle, role) values ($1, $2, $3) returning id",
    [p.id, handle, handle === "ana" ? "admin" : "member"]);
  await pool.query("insert into member_tokens (member_id, token_hash, device) values ($1, $2, 'seed')", [m.id, hashSecret(tokens[handle])]);
}
await mkdir(new URL(".concord-local/", root), { recursive: true });
await writeFile(new URL(".concord-local/tokens.json", root), JSON.stringify(tokens, null, 2) + "\n", { mode: 0o600 });
console.log(`project demo seeded with members: ${members.join(", ")} (tokens in .concord-local/tokens.json)`);
await pool.end();
