// Work graph access and the matching pipeline (retrieve → judge → route → persist).
import {
  areaOf, type AlertView, type Briefing, type CheckRequest, type CheckResult, type ContractChange,
  type Feedback, type Tier, type WorkCard, type WorkCardInput,
} from "@concord/shared";
import { pool, toVector } from "./db/pool.ts";
import { hashSecret } from "./secrets.ts";
import { embed } from "./embed.ts";
import { RulesJudge, contractsMatch, type Effort, type Judge, type Verdict } from "./judge.ts";
import { route, tierRank } from "./router.ts";

export interface Member { memberId: string; projectId: string; handle: string; role: "admin" | "member"; tokenId: string }

const judge: Judge = new RulesJudge();
const MEMORY_DAYS = Number(process.env.CONCORD_MEMORY_DAYS ?? 30);
const RETRIEVE_MIN_SIMILARITY = 0.35;
/**
 * A card whose session hasn't been seen for this long stops counting: it claims no files, triggers no alerts
 * and leaves briefings. Most sessions end without marking their card merged or abandoned, so without this a
 * closed session would keep claiming its files forever. It counts again as soon as the session is used.
 */
const STALE_DAYS = (() => {
  const d = Number(process.env.CONCORD_STALE_DAYS || 3);
  return Number.isFinite(d) && d > 0 ? d : 3;
})();
/** SQL condition: session alias `s` was active recently enough for its card to count. */
const live = (s: string) => `${s}.last_seen > now() - make_interval(secs => ${STALE_DAYS * 86400})`;
const uniq = <T,>(xs: T[]) => [...new Set(xs)];

// ---------- members and sessions ----------

export async function authenticate(token: string | undefined): Promise<Member | null> {
  if (!token) return null;
  const { rows: [r] } = await pool.query(
    `select t.id as token_id, m.id as member_id, m.project_id, m.handle, m.role
     from member_tokens t join members m on m.id = t.member_id where t.token_hash = $1`, [hashSecret(token)]);
  if (!r) return null;
  // Record use for `concord devices`, at most once a minute per token.
  await pool.query(
    "update member_tokens set last_used_at = now() where id = $1 and (last_used_at is null or last_used_at < now() - interval '1 minute')",
    [r.token_id]);
  return { memberId: r.member_id, projectId: r.project_id, handle: r.handle, role: r.role, tokenId: r.token_id };
}

export async function ensureSession(m: Member, sessionId: string, tool = "claude-code"): Promise<void> {
  const { rows } = await pool.query(
    `with prev as (select last_seen from sessions where id = $1)
     insert into sessions (id, project_id, member_id, tool) values ($1, $2, $3, $4)
     on conflict (id) do update set last_seen = now()
     returning member_id, (select last_seen from prev) as prev_seen`, [sessionId, m.projectId, m.memberId, tool]);
  if (rows[0].member_id !== m.memberId) throw new HttpError(403, "session belongs to another member");
  // A stale session came back: its card counts again, so match it against what happened meanwhile.
  const prevSeen: Date | null = rows[0].prev_seen;
  if (prevSeen && Date.now() - prevSeen.getTime() > STALE_DAYS * 86400_000) {
    const { rows: [c] } = await pool.query(
      "select id from work_cards where session_id = $1 and status not in ('merged','abandoned')", [sessionId]);
    if (c) await runMatcher(c.id);
  }
}

export async function setPrivate(m: Member, sessionId: string, isPrivate: boolean): Promise<void> {
  await ensureSession(m, sessionId);
  await applyPrivate(sessionId, isPrivate);
}

/** From the web panel: make the session behind one of this member's cards private or shared again. */
export async function setCardSessionPrivate(m: Member, cardId: string, isPrivate: boolean): Promise<void> {
  const c = await ownCard(m, cardId);
  await applyPrivate(c.session_id, isPrivate);
}

async function applyPrivate(sessionId: string, isPrivate: boolean): Promise<void> {
  await pool.query("update sessions set private = $2 where id = $1", [sessionId, isPrivate]);
  const { rows: [c] } = await pool.query("select id, hidden, status from work_cards where session_id = $1", [sessionId]);
  if (!c) return;
  // Going private withdraws what was already shared; going public shares the card again.
  if (isPrivate) await resolveAlertsFor(c.id);
  else if (!c.hidden && !["merged", "abandoned"].includes(c.status)) await runMatcher(c.id);
}

async function resolveAlertsFor(cardId: string): Promise<void> {
  await pool.query("update alerts set state = 'resolved', updated_at = now() where (card_a = $1 or card_b = $1) and state = 'open'", [cardId]);
}

/** One of this member's own cards, with its session's private flag. */
async function ownCard(m: Member, cardId: string) {
  const { rows: [c] } = await pool.query(
    `select c.*, s.private from work_cards c join sessions s on s.id = c.session_id
     where c.id = $1 and c.member_id = $2`, [cardId, m.memberId]);
  if (!c) throw new HttpError(404, "no such work card of yours");
  return c;
}
const shareable = (c: { hidden: boolean; private: boolean; status: string }) =>
  !c.hidden && !c.private && !["merged", "abandoned"].includes(c.status);

/** Hide a card from teammates (withdrawing its alerts), or show it again. */
export async function setHidden(m: Member, cardId: string, hidden: boolean): Promise<void> {
  const c = await ownCard(m, cardId);
  await pool.query("update work_cards set hidden = $2 where id = $1", [cardId, hidden]);
  if (hidden) await resolveAlertsFor(cardId);
  else if (shareable({ ...c, hidden: false })) await runMatcher(cardId);
}

/** The author rewrites what their card says. Alerts are re-judged against the new goal. */
export async function editGoal(m: Member, cardId: string, goal: string): Promise<void> {
  const c = await ownCard(m, cardId);
  await pool.query("update work_cards set goal = $2, embedding = $3, auto = false, updated_at = now() where id = $1",
    [cardId, goal, toVector(await embed(goal))]);
  if (!shareable(c)) return;
  await resolveAlertsFor(cardId);
  await runMatcher(cardId);
}

export class HttpError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

// ---------- work cards ----------

function rowToCard(r: any): WorkCard {
  return {
    id: r.id, sessionId: r.session_id, author: r.author, goal: r.goal, areas: r.areas, files: r.files,
    contractsUsed: r.contracts_used, contractsChanged: r.contracts_changed, status: r.status,
    hidden: r.hidden, auto: r.auto, updatedAt: new Date(r.updated_at).toISOString(),
    ...(r.stale === undefined ? {} : { stale: r.stale }),
  };
}

const CARD_SELECT = `select c.*, m.handle as author from work_cards c join members m on m.id = c.member_id`;

export async function getCard(sessionId: string): Promise<WorkCard | null> {
  const { rows } = await pool.query(`${CARD_SELECT} where c.session_id = $1`, [sessionId]);
  return rows[0] ? rowToCard(rows[0]) : null;
}

export async function upsertCard(m: Member, sessionId: string, input: WorkCardInput): Promise<WorkCard> {
  await ensureSession(m, sessionId);
  const prev = await getCard(sessionId);
  const { rows: [s] } = await pool.query("select touched_files from sessions where id = $1", [sessionId]);
  const files = uniq([...input.files, ...(prev?.files ?? []), ...s.touched_files]);
  const areas = uniq([...input.areas, ...files.map(areaOf)]).filter((a) => a !== ".");
  const embedding = prev && !prev.auto && prev.goal === input.goal ? undefined : await embed(input.goal);

  const { rows } = await pool.query(
    `insert into work_cards (session_id, project_id, member_id, goal, areas, files, contracts_used, contracts_changed, status, embedding)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
     on conflict (session_id) do update set goal = excluded.goal, areas = excluded.areas, files = excluded.files,
       contracts_used = excluded.contracts_used, contracts_changed = excluded.contracts_changed, status = excluded.status,
       embedding = coalesce($11::vector, work_cards.embedding), auto = false, updated_at = now()
     returning id`,
    [sessionId, m.projectId, m.memberId, input.goal, areas, files, input.contractsUsed,
      JSON.stringify(input.contractsChanged), input.status, toVector(embedding ?? null), toVector(embedding ?? null)]);

  if (input.status === "merged" && prev?.status !== "merged") await memoryFromCard(rows[0].id);
  if (input.status === "merged" || input.status === "abandoned") {
    await pool.query("update alerts set state = 'resolved', updated_at = now() where (card_a = $1 or card_b = $1) and state = 'open'", [rows[0].id]);
  } else {
    await runMatcher(rows[0].id);
  }
  return (await getCard(sessionId))!;
}

const placeholderGoal = (areas: string[]) =>
  `Unspecified work in ${areas.length ? areas.join(", ") : "the project root"} (no summary shared yet).`;

/**
 * Record files the session edited. A session that edits without having shared a card gets a placeholder card
 * (files and areas only), so its teammates still see overlap. Re-matches when the work reaches a new area (drift).
 */
export async function touchFiles(m: Member, sessionId: string, files: string[]): Promise<void> {
  await ensureSession(m, sessionId);
  const card = await getCard(sessionId);
  if (!card) {
    const { rows: [s] } = await pool.query(
      "update sessions set touched_files = (select array(select distinct unnest(touched_files || $2::text[]))) where id = $1 returning touched_files, private",
      [sessionId, files]);
    const areas = uniq((s.touched_files as string[]).map(areaOf)).filter((a) => a !== ".");
    const { rows } = await pool.query(
      `insert into work_cards (session_id, project_id, member_id, goal, areas, files, status, auto)
       values ($1, $2, $3, $4, $5, $6, 'building', true) on conflict (session_id) do nothing returning id`,
      [sessionId, m.projectId, m.memberId, placeholderGoal(areas), areas, s.touched_files]);
    if (rows[0]) await runMatcher(rows[0].id);
    return;
  }
  const newFiles = files.filter((f) => !card.files.includes(f));
  if (!newFiles.length) return;
  const newAreas = uniq(newFiles.map(areaOf).filter((a) => a !== "." && !card.areas.includes(a)));
  await pool.query(
    `update work_cards set files = files || $2::text[], areas = areas || $3::text[],
       goal = case when auto then $4 else goal end, updated_at = now() where id = $1`,
    [card.id, newFiles, newAreas, placeholderGoal([...card.areas, ...newAreas])]);
  if (newAreas.length) await runMatcher(card.id);
}

async function memoryFromCard(cardId: string): Promise<void> {
  await pool.query(
    `insert into memory_events (project_id, kind, author, summary, areas, files, contracts_changed, source_card, embedding)
     select c.project_id, 'merge', m.handle, c.goal, c.areas, c.files, c.contracts_changed, c.id, c.embedding
     from work_cards c join members m on m.id = c.member_id where c.id = $1`, [cardId]);
}

export async function addMemory(m: Member, ev: {
  kind: "merge" | "revert" | "decision" | "abandonment"; author?: string; summary: string;
  files?: string[]; areas?: string[]; contractsChanged?: ContractChange[]; links?: string[]; at?: string;
}): Promise<string> {
  const files = ev.files ?? [];
  const areas = uniq([...(ev.areas ?? []), ...files.map(areaOf)]).filter((a) => a !== ".");
  const { rows } = await pool.query(
    `insert into memory_events (project_id, kind, author, summary, areas, files, contracts_changed, links, embedding, created_at)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9, coalesce($10::timestamptz, now())) returning id`,
    [m.projectId, ev.kind, ev.author ?? m.handle, ev.summary, areas, files, JSON.stringify(ev.contractsChanged ?? []),
      ev.links ?? [], toVector(await embed(ev.summary)), ev.at ?? null]);
  return rows[0].id;
}

// ---------- matcher ----------

interface Candidate extends Effort { similarity: number; startedAt: Date }

function overlap(a: string[], b: string[]) { return a.filter((x) => b.includes(x)); }

function sharesContract(a: Effort, b: Effort): boolean {
  const relied = (e: Effort) => [...e.contractsUsed, ...e.contractsChanged.map((c) => c.name)];
  return a.contractsChanged.some((c) => relied(b).some((u) => contractsMatch(c.name, u)))
    || b.contractsChanged.some((c) => relied(a).some((u) => contractsMatch(c.name, u)));
}

/** Stage 1: active cards and recent memory that could be related to this card. */
async function retrieve(cardId: string): Promise<{ me: Candidate; candidates: Candidate[] }> {
  const { rows: [me] } = await pool.query(
    `select c.*, m.handle as author, s.started_at from work_cards c
     join members m on m.id = c.member_id join sessions s on s.id = c.session_id where c.id = $1`, [cardId]);
  const self: Candidate = {
    kind: "card", id: me.id, author: me.author, goal: me.goal, areas: me.areas, files: me.files,
    contractsUsed: me.contracts_used, contractsChanged: me.contracts_changed, status: me.status,
    similarity: 1, startedAt: me.started_at,
  };

  const { rows: cards } = await pool.query(
    `select c.*, m.handle as author, s.started_at, 1 - (c.embedding <=> (select embedding from work_cards where id = $1)) as similarity
     from work_cards c join members m on m.id = c.member_id join sessions s on s.id = c.session_id
     where c.project_id = $2 and c.id <> $1 and not c.hidden and not s.private
       and c.status not in ('merged', 'abandoned') and ${live("s")}`, [cardId, me.project_id]);
  const { rows: mems } = await pool.query(
    `select e.*, 1 - (e.embedding <=> (select embedding from work_cards where id = $1)) as similarity
     from memory_events e
     where e.project_id = $2 and e.kind = 'merge' and e.reverted_at is null and e.created_at > now() - make_interval(days => $3)
       and (e.source_card is null or e.source_card <> $1)`, [cardId, me.project_id, MEMORY_DAYS]);

  const candidates: Candidate[] = [
    ...cards.map((r): Candidate => ({
      kind: "card", id: r.id, author: r.author, goal: r.goal, areas: r.areas, files: r.files,
      contractsUsed: r.contracts_used, contractsChanged: r.contracts_changed, status: r.status,
      similarity: Number(r.similarity ?? 0), startedAt: r.started_at,
    })),
    ...mems.map((r): Candidate => ({
      kind: "memory", id: r.id, author: r.author, goal: r.summary, areas: r.areas, files: r.files,
      contractsUsed: [], contractsChanged: r.contracts_changed, status: "merged",
      similarity: Number(r.similarity ?? 0), startedAt: r.created_at,
    })),
  ].filter((c) =>
    c.similarity >= RETRIEVE_MIN_SIMILARITY
    || sharesContract(self, c)
    || (c.kind === "card" && (overlap(self.files, c.files).length > 0 || overlap(self.areas, c.areas).length > 0)));
  return { me: self, candidates };
}

export async function runMatcher(cardId: string): Promise<void> {
  const { rows: [{ project_id: projectId, private: isPrivate, hidden }] } = await pool.query(
    "select c.project_id, s.private, c.hidden from work_cards c join sessions s on s.id = c.session_id where c.id = $1", [cardId]);
  // A private session or hidden card shares nothing, so it must not appear in anyone's alerts.
  if (isPrivate || hidden) return;
  const { me, candidates } = await retrieve(cardId);

  for (const other of candidates) {
    const verdict = await judge.judge(me, other, {
      goalSimilarity: other.similarity,
      sharedFiles: overlap(me.files, other.files),
      sharedAreas: overlap(me.areas, other.areas),
    });
    await recordPair(projectId, me, other, verdict);
  }
}

/** Persist one judged pair: open, update or resolve its alert and queue it for each recipient. `me` is always a card. */
async function recordPair(projectId: string, me: Candidate, other: Candidate, verdict: Verdict): Promise<void> {
  const pairKey = other.kind === "memory" ? `${me.id}:m:${other.id}` : [me.id, other.id].sort().join(":");
  const routing = route(verdict, me, other, me.startedAt >= other.startedAt);

  if (!routing) {
    await pool.query("update alerts set state = 'resolved', updated_at = now() where pair_key = $1 and state = 'open'", [pairKey]);
    return;
  }

  const { rows: [alert] } = await pool.query(
    `insert into alerts (project_id, card_a, card_b, memory_b, pair_key, relationship, tier, confidence, rationale)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9)
     on conflict (pair_key) do update set relationship = excluded.relationship, tier = excluded.tier,
       confidence = excluded.confidence, rationale = excluded.rationale, updated_at = now(),
       state = case when alerts.state = 'resolved' then 'open' else alerts.state end
     returning id`,
    [projectId, me.id, other.kind === "card" ? other.id : null, other.kind === "memory" ? other.id : null,
      pairKey, verdict.relationship, routing.tier, verdict.confidence, verdict.rationale]);

  for (const r of routing.recipients) {
    const cardOfRecipient = r.side === "a" ? me.id : other.id;
    // A follow-up only re-notifies when it escalates the tier; otherwise it updates the existing alert quietly.
    await pool.query(
      `insert into alert_recipients (alert_id, session_id, card_id, tier, message)
       select $1, c.session_id, c.id, $3, $4 from work_cards c where c.id = $2
       on conflict (alert_id, session_id) do update set message = excluded.message, tier = excluded.tier,
         delivered_at = case when $5::int > (case alert_recipients.tier when 'info' then 0 when 'heads_up' then 1 when 'decision' then 2 else 3 end)
                             then null else alert_recipients.delivered_at end`,
      [alert.id, cardOfRecipient, r.tier, r.message, tierRank(r.tier)]);
  }
}

/**
 * A teammate's merge just landed (spec moment 4): compare it with every active card it could affect.
 * The merge author's own cards are skipped; they already know about their own work.
 */
export async function matchMemory(memoryId: string): Promise<void> {
  const { rows: [e] } = await pool.query("select * from memory_events where id = $1", [memoryId]);
  if (!e || e.kind !== "merge" || e.reverted_at) return;
  const mem: Candidate = {
    kind: "memory", id: e.id, author: e.author, goal: e.summary, areas: e.areas, files: e.files,
    contractsUsed: [], contractsChanged: e.contracts_changed, status: "merged", similarity: 1, startedAt: e.created_at,
  };
  const { rows: cards } = await pool.query(
    `select c.*, m.handle as author, s.started_at, 1 - (c.embedding <=> $2) as similarity
     from work_cards c join members m on m.id = c.member_id join sessions s on s.id = c.session_id
     where c.project_id = $1 and not c.hidden and not s.private and c.status not in ('merged', 'abandoned')
       and m.handle <> $3 and ${live("s")}`, [e.project_id, e.embedding, e.author]);
  for (const r of cards) {
    const card: Candidate = {
      kind: "card", id: r.id, author: r.author, goal: r.goal, areas: r.areas, files: r.files,
      contractsUsed: r.contracts_used, contractsChanged: r.contracts_changed, status: r.status,
      similarity: 1, startedAt: r.started_at,
    };
    const similarity = Number(r.similarity ?? 0);
    if (similarity < RETRIEVE_MIN_SIMILARITY && !sharesContract(card, mem)) continue;
    const verdict = await judge.judge(card, mem, {
      goalSimilarity: similarity, sharedFiles: overlap(card.files, mem.files), sharedAreas: overlap(card.areas, mem.areas),
    });
    await recordPair(e.project_id, card, mem, verdict);
  }
}

// ---------- reading alerts ----------

const ALERT_VIEW_SQL = `
  select r.alert_id, r.tier, r.message, a.relationship, a.confidence, a.rationale, a.updated_at,
         coalesce(oc.goal, me.summary) as other_goal,
         coalesce(om.handle, me.author) as other_author,
         coalesce(oc.status, 'merged') as other_status,
         case when a.memory_b is not null then 'memory' else 'card' end as other_kind
  from alert_recipients r
  join alerts a on a.id = r.alert_id
  left join work_cards oc on oc.id = case when a.card_a = r.card_id then a.card_b else a.card_a end
  left join sessions os on os.id = oc.session_id
  left join members om on om.id = oc.member_id
  left join memory_events me on me.id = a.memory_b
  where r.session_id = $1 and a.state = 'open' and (oc.id is null or ${live("os")})`;

function rowToAlert(r: any): AlertView {
  return {
    id: r.alert_id, tier: r.tier, relationship: r.relationship, confidence: Number(r.confidence),
    rationale: r.rationale, message: r.message, updatedAt: new Date(r.updated_at).toISOString(),
    other: { kind: r.other_kind, author: r.other_author, goal: r.other_goal, status: r.other_status },
  };
}

/** Undelivered alerts for a session, optionally only some tiers; marks them delivered. */
export async function takePending(sessionId: string, tiers?: Tier[]): Promise<AlertView[]> {
  const { rows } = await pool.query(
    `${ALERT_VIEW_SQL} and r.delivered_at is null ${tiers ? "and r.tier = any($2)" : ""} order by a.updated_at`,
    tiers ? [sessionId, tiers] : [sessionId]);
  if (rows.length) {
    await pool.query("update alert_recipients set delivered_at = now() where session_id = $1 and alert_id = any($2)",
      [sessionId, rows.map((r) => r.alert_id)]);
  }
  return rows.map(rowToAlert);
}

export async function openAlerts(sessionId: string): Promise<AlertView[]> {
  const { rows } = await pool.query(`${ALERT_VIEW_SQL} order by a.updated_at desc`, [sessionId]);
  return rows.map(rowToAlert);
}

export async function feedback(m: Member, sessionId: string, alertId: string, fb: Feedback): Promise<void> {
  await ensureSession(m, sessionId);
  const { rowCount } = await pool.query(
    "update alert_recipients set feedback = $3 where alert_id = $1 and session_id = $2", [alertId, sessionId, fb]);
  if (!rowCount) throw new HttpError(404, "no such alert for this session");
}

// ---------- briefing and check ----------

export async function briefing(m: Member, sessionId: string): Promise<Briefing> {
  await ensureSession(m, sessionId);
  const { rows: active } = await pool.query(
    `${CARD_SELECT} join sessions s on s.id = c.session_id
     where c.project_id = $1 and not c.hidden and not s.private and c.status not in ('merged','abandoned')
       and ${live("s")}
     order by c.updated_at desc limit 20`, [m.projectId]);
  const { rows: merges } = await pool.query(
    `select summary, areas, created_at from memory_events where project_id = $1 and kind = 'merge' and reverted_at is null
     and created_at > now() - make_interval(days => $2) order by created_at desc limit 10`, [m.projectId, MEMORY_DAYS]);
  return {
    sessionId, me: m.handle,
    activeEfforts: active.filter((r) => r.session_id !== sessionId).map((r) => ({
      author: r.author, goal: r.goal, areas: r.areas, status: r.status, mine: r.member_id === m.memberId,
    })),
    recentMerges: merges.map((r) => ({ summary: r.summary, areas: r.areas, at: new Date(r.created_at).toISOString() })),
    pendingAlerts: await takePending(sessionId),
    hasCard: !!(await getCard(sessionId).then((c) => c && !c.auto)),
  };
}

export async function check(m: Member, req: CheckRequest): Promise<CheckResult> {
  await ensureSession(m, req.sessionId);
  const files = req.files ?? [];
  const areas = uniq(files.map(areaOf)).filter((a) => a !== ".");
  const { rows: others } = await pool.query(
    `${CARD_SELECT} join sessions s on s.id = c.session_id
     where c.project_id = $1 and c.session_id <> $2 and not c.hidden and not s.private
       and c.status not in ('merged','abandoned') and ${live("s")}`, [m.projectId, req.sessionId]);

  const claims = others.flatMap((r) => {
    const hit = [...overlap(files, r.files), ...overlap(areas, r.areas).map((a: string) => `${a}/`)];
    return hit.length ? [{ author: r.member_id === m.memberId ? "you (another session)" : r.author, goal: r.goal, overlap: uniq(hit) }] : [];
  });
  const contractChanges = (req.contracts ?? []).flatMap((name) =>
    others.flatMap((r) => (r.contracts_changed as ContractChange[])
      .filter((c) => contractsMatch(c.name, name))
      .map((c) => ({ author: r.author, contract: c, status: r.status }))));

  let similar: CheckResult["similar"] = [];
  if (req.goal) {
    const v = toVector(await embed(req.goal));
    const { rows } = await pool.query(
      `(select 'card' as kind, m.handle as author, c.goal, 1 - (c.embedding <=> $1) as similarity
        from work_cards c join members m on m.id = c.member_id join sessions s on s.id = c.session_id
        where c.project_id = $2 and c.session_id <> $3 and not c.hidden and not s.private and c.status not in ('merged','abandoned')
          and ${live("s")})
       union all
       (select 'memory', e.author, e.summary, 1 - (e.embedding <=> $1) from memory_events e
        where e.project_id = $2 and e.kind = 'merge' and e.reverted_at is null and e.created_at > now() - make_interval(days => $4))
       order by similarity desc limit 5`, [v, m.projectId, req.sessionId, MEMORY_DAYS]);
    similar = rows.filter((r) => Number(r.similarity) >= 0.45)
      .map((r) => ({ kind: r.kind, author: r.author, goal: r.goal, similarity: Number(Number(r.similarity).toFixed(2)) }));
  }
  return { claims, contractChanges, similar, recentMerges: await mergesTouching(m, req.sessionId, files), pendingAlerts: await takePending(req.sessionId) };
}

/**
 * Teammates' merges in the memory window that touched any of these files. Each merge is reported
 * once per session, so repeated edits to the same file stay quiet. The member's own merges are skipped.
 */
async function mergesTouching(m: Member, sessionId: string, files: string[]): Promise<CheckResult["recentMerges"]> {
  if (!files.length) return [];
  const { rows } = await pool.query(
    `select e.id, e.author, e.summary, e.created_at, array(select unnest(e.files) intersect select unnest($3::text[])) as hit
     from memory_events e, sessions s
     where s.id = $2 and e.project_id = $1 and e.kind = 'merge' and e.reverted_at is null and e.author <> $4
       and e.created_at > now() - make_interval(days => $5)
       and e.files && $3::text[] and not (e.id = any(s.reported_merges))
     order by e.created_at desc`, [m.projectId, sessionId, files, m.handle, MEMORY_DAYS]);
  if (rows.length) {
    await pool.query("update sessions set reported_merges = reported_merges || $2::uuid[] where id = $1", [sessionId, rows.map((r) => r.id)]);
  }
  return rows.map((r) => ({ author: r.author, summary: r.summary, files: r.hit, at: new Date(r.created_at).toISOString() }));
}

export async function listCards(m: Member): Promise<WorkCard[]> {
  const { rows } = await pool.query(
    `select c.*, m.handle as author, not (${live("s")}) as stale
     from work_cards c join members m on m.id = c.member_id join sessions s on s.id = c.session_id
     where c.project_id = $1 and not c.hidden and not s.private
     order by c.updated_at desc`, [m.projectId]);
  return rows.map(rowToCard);
}

// ---------- what was shared about a member (web panel) ----------

export interface SharedAboutMe {
  cards: (WorkCard & { private: boolean; visible: boolean; lastSeen: string })[];
  told: { recipient: string; tier: Tier; message: string; about: string; at: string; open: boolean; delivered: boolean; feedback: Feedback | null }[];
  merges: { summary: string; at: string; reverted: boolean; links: string[] }[];
}

export async function sharedAboutMe(m: Member): Promise<SharedAboutMe> {
  const { rows: cards } = await pool.query(
    `select c.*, m.handle as author, s.private, s.last_seen, ${live("s")} as live
     from work_cards c join members m on m.id = c.member_id join sessions s on s.id = c.session_id
     where c.member_id = $1 order by c.updated_at desc limit 100`, [m.memberId]);
  // Messages delivered to teammates' sessions about this member's cards or merges.
  const { rows: told } = await pool.query(
    `select rm.handle as recipient, r.tier, r.message, r.delivered_at, r.feedback, a.state, a.updated_at,
            coalesce(mc.goal, me.summary) as about
     from alerts a
     join alert_recipients r on r.alert_id = a.id
     join sessions rs on rs.id = r.session_id join members rm on rm.id = rs.member_id
     left join work_cards mc on mc.id in (a.card_a, a.card_b) and mc.member_id = $1
     left join memory_events me on me.id = a.memory_b and me.author = $3
     where a.project_id = $2 and rm.id <> $1 and (mc.id is not null or me.id is not null)
     order by a.updated_at desc limit 100`, [m.memberId, m.projectId, m.handle]);
  const { rows: merges } = await pool.query(
    `select summary, created_at, reverted_at, links from memory_events
     where project_id = $1 and author = $2 and kind = 'merge' order by created_at desc limit 50`, [m.projectId, m.handle]);
  return {
    cards: cards.map((r) => ({
      ...rowToCard(r), stale: !r.live, private: r.private, lastSeen: new Date(r.last_seen).toISOString(),
      visible: !r.private && !r.hidden && r.live && !["merged", "abandoned"].includes(r.status),
    })),
    told: told.map((r) => ({
      recipient: r.recipient, tier: r.tier, message: r.message, about: r.about, at: new Date(r.updated_at).toISOString(),
      open: r.state === "open", delivered: !!r.delivered_at, feedback: r.feedback,
    })),
    merges: merges.map((r) => ({ summary: r.summary, at: new Date(r.created_at).toISOString(), reverted: !!r.reverted_at, links: r.links })),
  };
}
