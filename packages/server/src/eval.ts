// Measures matching quality: runs the judge over labelled pairs (eval/cases.json) with the real embedding model,
// and summarizes the feedback people gave on real alerts.
//
//   npm run eval                                   labelled pairs only
//   npm run eval -- --feedback                     also feedback from the database (DATABASE_URL)
//   npm run eval -- --min-precision 0.8 --min-recall 0.8   exit 1 below these alert-level scores (CI)
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { areaOf, type ContractChange, type Relationship } from "@concord/shared";
import { embed, cosine } from "./embed.ts";
import { RulesJudge, contractsMatch, type Effort, type Judge } from "./judge.ts";

interface Side { kind?: "card" | "memory"; goal: string; areas?: string[]; files?: string[]; used?: string[]; changed?: [string, ContractChange["kind"], string?][] }
interface Case { id: string; expect: Relationship; a: Side; b: Side }

const RELS: Relationship[] = ["duplicate", "depends_on", "contradicts", "same_area", "unrelated"];
// Kept in step with store.ts: pairs below this similarity, with no shared contract or overlap, never reach the judge.
const RETRIEVE_MIN_SIMILARITY = 0.35;

const { values: flags } = parseArgs({
  options: { feedback: { type: "boolean" }, "min-precision": { type: "string" }, "min-recall": { type: "string" }, verbose: { type: "boolean", short: "v" } },
});

function effort(s: Side, id: string, author: string): Effort {
  const files = s.files ?? [];
  return {
    kind: s.kind ?? "card", id, author, goal: s.goal, files,
    areas: [...new Set([...(s.areas ?? []), ...files.map(areaOf)])].filter((a) => a !== "."),
    contractsUsed: s.used ?? [], status: s.kind === "memory" ? "merged" : "building",
    contractsChanged: (s.changed ?? []).map(([name, kind, to]) => ({ name, kind, ...(to ? { to } : {}) })),
  };
}

const overlap = (x: string[], y: string[]) => x.filter((v) => y.includes(v));
const sharesContract = (a: Effort, b: Effort) => {
  const relied = (e: Effort) => [...e.contractsUsed, ...e.contractsChanged.map((c) => c.name)];
  return a.contractsChanged.some((c) => relied(b).some((u) => contractsMatch(c.name, u)))
    || b.contractsChanged.some((c) => relied(a).some((u) => contractsMatch(c.name, u)));
};

async function runCases(judge: Judge) {
  const { cases } = JSON.parse(readFileSync(new URL("../eval/cases.json", import.meta.url), "utf8")) as { cases: Case[] };
  const rows: { id: string; expect: Relationship; got: Relationship; sim: number; confidence: number }[] = [];
  for (const c of cases) {
    // The matcher always puts the card on side a; a memory event is always side b.
    const [sa, sb] = c.a.kind === "memory" ? [c.b, c.a] : [c.a, c.b];
    const a = effort(sa, `${c.id}:a`, "alice"), b = effort(sb, `${c.id}:b`, "bob");
    const sim = cosine(await embed(a.goal), await embed(b.goal));
    const sharedFiles = overlap(a.files, b.files), sharedAreas = overlap(a.areas, b.areas);
    const retrieved = sim >= RETRIEVE_MIN_SIMILARITY || sharesContract(a, b)
      || (b.kind === "card" && (sharedFiles.length > 0 || sharedAreas.length > 0));
    const v = retrieved ? await judge.judge(a, b, { goalSimilarity: sim, sharedFiles, sharedAreas }) : { relationship: "unrelated" as const, confidence: 1 };
    rows.push({ id: c.id, expect: c.expect, got: v.relationship, sim, confidence: v.confidence });
  }
  return rows;
}

const pct = (n: number, d: number) => (d ? `${((100 * n) / d).toFixed(0)}%` : "–").padStart(5);

function report(rows: Awaited<ReturnType<typeof runCases>>) {
  console.log(`Labelled pairs: ${rows.length}\n`);
  console.log(`${"expected \\ judged".padEnd(18)}${RELS.map((r) => r.slice(0, 11).padStart(12)).join("")}`);
  for (const e of RELS) {
    console.log(`${e.padEnd(18)}${RELS.map((g) => String(rows.filter((r) => r.expect === e && r.got === g).length || ".").padStart(12)).join("")}`);
  }
  console.log(`\n${"relationship".padEnd(14)}precision  recall`);
  for (const rel of RELS) {
    const tp = rows.filter((r) => r.expect === rel && r.got === rel).length;
    console.log(`${rel.padEnd(14)}${pct(tp, rows.filter((r) => r.got === rel).length).padStart(9)}  ${pct(tp, rows.filter((r) => r.expect === rel).length).padStart(6)}`);
  }
  // Alert level: did someone get told when they should have, and only then?
  const alerted = rows.filter((r) => r.got !== "unrelated"), shouldAlert = rows.filter((r) => r.expect !== "unrelated");
  const tp = alerted.filter((r) => r.expect !== "unrelated").length;
  const precision = alerted.length ? tp / alerted.length : 1, recall = shouldAlert.length ? tp / shouldAlert.length : 1;
  const exact = rows.filter((r) => r.got === r.expect).length;
  console.log(`\nAlert precision ${pct(tp, alerted.length).trim()} (of ${alerted.length} alerts, ${alerted.length - tp} were noise)`);
  console.log(`Alert recall    ${pct(tp, shouldAlert.length).trim()} (of ${shouldAlert.length} real overlaps, ${shouldAlert.length - tp} missed)`);
  console.log(`Exact relationship ${pct(exact, rows.length).trim()}`);
  const wrong = rows.filter((r) => r.got !== r.expect || flags.verbose);
  if (wrong.length) {
    console.log(`\n${flags.verbose ? "All pairs" : "Mismatches"}:`);
    for (const r of wrong) console.log(`  ${r.id.padEnd(28)} expected ${r.expect.padEnd(12)} judged ${r.got.padEnd(12)} similarity ${r.sim.toFixed(2)}`);
  }
  return { precision, recall };
}

async function feedbackReport() {
  const { pool } = await import("./db/pool.ts");
  try {
    const { rows } = await pool.query(
      `select a.relationship, r.tier, count(*)::int as alerts, count(r.feedback)::int as rated,
              count(*) filter (where r.feedback = 'useful')::int as useful,
              count(*) filter (where r.feedback = 'not_relevant')::int as not_relevant,
              count(*) filter (where r.feedback = 'known_fine')::int as known_fine
       from alert_recipients r join alerts a on a.id = r.alert_id where r.delivered_at is not null
       group by 1, 2 order by 1, 2`);
    console.log(`\nFeedback on delivered alerts (all projects on ${new URL(process.env.DATABASE_URL ?? "postgres://localhost/concord").host || "localhost"}):`);
    if (!rows.length) { console.log("  none delivered yet"); return; }
    console.log(`  ${"relationship".padEnd(13)}${"tier".padEnd(10)}${"alerts".padStart(7)}${"rated".padStart(7)}${"useful".padStart(8)}${"not rel.".padStart(10)}${"known".padStart(7)}   useful rate`);
    for (const r of rows) {
      console.log(`  ${r.relationship.padEnd(13)}${r.tier.padEnd(10)}${String(r.alerts).padStart(7)}${String(r.rated).padStart(7)}${String(r.useful).padStart(8)}${String(r.not_relevant).padStart(10)}${String(r.known_fine).padStart(7)}   ${pct(r.useful, r.rated)}`);
    }
    console.log("  Add a labelled case to eval/cases.json for each \"not relevant\" alert worth keeping as a regression test.");
  } finally {
    await pool.end();
  }
}

const scores = report(await runCases(new RulesJudge()));
if (flags.feedback) await feedbackReport();

const minP = Number(flags["min-precision"] ?? 0), minR = Number(flags["min-recall"] ?? 0);
if (scores.precision < minP || scores.recall < minR) {
  console.error(`\nBelow the required alert precision ${minP} / recall ${minR}.`);
  process.exitCode = 1;
}
