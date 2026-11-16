// Creates the "demo" project with three members and writes their tokens to .concord-local/tokens.json
// (gitignored). Tokens are random dev values, not secrets for any other service.
import { randomBytes } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { pool } from "./pool.ts";

const root = new URL("../../../../", import.meta.url);
const members = ["ana", "ben", "cara", "dev"];
const { rows: [p] } = await pool.query(
  "insert into projects (name) values ('demo') on conflict (name) do update set name = excluded.name returning id");
const tokens: Record<string, string> = {};
for (const handle of members) {
  const token = `cc_dev_${randomBytes(16).toString("hex")}`;
  const { rows } = await pool.query(
    `insert into members (project_id, handle, token) values ($1, $2, $3)
     on conflict (project_id, handle) do update set handle = excluded.handle returning token`, [p.id, handle, token]);
  tokens[handle] = rows[0].token;
}
await mkdir(new URL(".concord-local/", root), { recursive: true });
await writeFile(new URL(".concord-local/tokens.json", root), JSON.stringify(tokens, null, 2) + "\n");
console.log(`project demo seeded with members: ${members.join(", ")} (tokens in .concord-local/tokens.json)`);
await pool.end();
