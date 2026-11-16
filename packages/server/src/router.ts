// Stage 4: map a verdict to alert tiers and per-recipient messages.
// Agent first, human second: only decision/conflict tiers ask the agent to involve the person.
import type { Tier } from "@concord/shared";
import type { Effort, Verdict } from "./judge.ts";

export const HUMAN_CONFIDENCE = Number(process.env.CONCORD_HUMAN_CONFIDENCE ?? 0.8);

export interface Recipient {
  side: "a" | "b";
  tier: Tier;
  message: string;
}

export interface Routing {
  tier: Tier;
  recipients: Recipient[];
}

const TIER_RANK: Record<Tier, number> = { info: 0, heads_up: 1, decision: 2, conflict: 3 };
export const tierRank = (t: Tier) => TIER_RANK[t];

/**
 * @param aIsNewer whether effort `a` started after `b` (the later effort is the one asked to decide).
 * Memory events (`b.kind === "memory"`) never receive alerts.
 */
export function route(v: Verdict, a: Effort, b: Effort, aIsNewer: boolean): Routing | null {
  const human = v.confidence >= HUMAN_CONFIDENCE;
  const other = (side: "a" | "b") => (side === "a" ? b : a);
  const recipients: Recipient[] = [];
  const add = (side: "a" | "b", tier: Tier, message: string) => {
    if (side === "b" && b.kind === "memory") return;
    recipients.push({ side, tier, message });
  };

  switch (v.relationship) {
    case "unrelated":
      return null;

    case "depends_on": {
      // Only the side that relies on the contract hears about it, and only its agent.
      const userSide = v.changer === "a" ? "b" : "a";
      const c = v.contract!;
      const hint = c.to ? ` New name: ${c.to}.` : "";
      add(userSide, "info", `${other(userSide).author}'s work changes ${c.name} (${c.kind}).${hint} Code in this session that uses it may need to follow.`);
      break;
    }

    case "contradicts": {
      for (const side of ["a", "b"] as const) {
        const them = other(side);
        const text = side === v.changer
          ? `This session changes ${v.contract!.name} (${v.contract!.kind}); ${them.author}'s active work "${them.goal}" relies on it.`
          : `${them.author} is changing ${v.contract!.name} (${v.contract!.kind}${v.contract!.to ? ` → ${v.contract!.to}` : ""}); this session's work relies on it.`;
        add(side, human ? "conflict" : "heads_up", human ? `${text} Suggested: the two people talk before going further.` : text);
      }
      break;
    }

    case "duplicate": {
      const decider: "a" | "b" = b.kind === "memory" || aIsNewer ? "a" : "b";
      const existing = other(decider);
      const what = existing.kind === "memory"
        ? `${existing.author} already merged similar work: "${existing.goal}".`
        : `${existing.author} is already working on something similar: "${existing.goal}" (${existing.status}).`;
      add(decider, human ? "decision" : "heads_up",
        human ? `${what} Suggested: tell the person before writing more code and offer to extend the existing work instead.` : what);
      if (existing.kind === "card") {
        const newcomer = decider === "a" ? a : b;
        add(decider === "a" ? "b" : "a", "heads_up", `${newcomer.author} has started similar work: "${newcomer.goal}".`);
      }
      break;
    }

    case "same_area": {
      for (const side of ["a", "b"] as const) add(side, "heads_up", `${other(side).author} is also active here: ${v.rationale}`);
      break;
    }
  }

  if (!recipients.length) return null;
  const tier = recipients.reduce<Tier>((t, r) => (tierRank(r.tier) > tierRank(t) ? r.tier : t), "info");
  return { tier, recipients };
}
