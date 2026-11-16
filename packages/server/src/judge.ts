// Stage 3 of the matcher: classify a pair of efforts.
// RulesJudge is a stand-in until a model key exists; a ClaudeJudge implements the same interface.
import type { ContractChange, Relationship } from "@concord/shared";

/** One side of a comparison: an active work card or a project-memory event. */
export interface Effort {
  kind: "card" | "memory";
  id: string;
  author: string;
  goal: string;
  areas: string[];
  files: string[];
  contractsUsed: string[];
  contractsChanged: ContractChange[];
  status: string;
}

export interface PairFacts {
  /** Cosine similarity of the two goal embeddings. */
  goalSimilarity: number;
  sharedFiles: string[];
  sharedAreas: string[];
}

export interface Verdict {
  relationship: Relationship;
  confidence: number;
  rationale: string;
  /** For depends_on / contradicts: which side changes the contract the other relies on. */
  changer?: "a" | "b";
  contract?: ContractChange;
}

export interface Judge {
  judge(a: Effort, b: Effort, facts: PairFacts): Promise<Verdict>;
}

export const DUPLICATE_MIN_SIMILARITY = 0.55;

const clamp = (x: number) => Math.max(0, Math.min(1, x));
const norm = (s: string) => s.trim().toLowerCase();

/** "Order.total" matches "Order.total" and "Order" (a use of the whole type). */
export function contractsMatch(changed: string, used: string): boolean {
  const c = norm(changed), u = norm(used);
  return c === u || c.startsWith(u + ".") || u.startsWith(c + ".");
}

function findContractHit(changer: Effort, user: Effort): ContractChange | undefined {
  // Prefer the most disruptive change if several apply.
  const order = ["remove", "replace", "rename", "modify", "add"];
  const relied = [...user.contractsUsed, ...user.contractsChanged.map((c) => c.name)];
  return changer.contractsChanged
    .filter((c) => c.kind !== "add" && relied.some((u) => contractsMatch(c.name, u)))
    .sort((x, y) => order.indexOf(x.kind) - order.indexOf(y.kind))[0];
}

function describeChange(c: ContractChange): string {
  switch (c.kind) {
    case "remove": return `removing ${c.name}`;
    case "replace": return `replacing ${c.name}${c.to ? ` with ${c.to}` : ""}`;
    case "rename": return `renaming ${c.name}${c.to ? ` to ${c.to}` : ""}`;
    case "modify": return `changing ${c.name}`;
    case "add": return `adding ${c.name}`;
  }
}

export class RulesJudge implements Judge {
  async judge(a: Effort, b: Effort, facts: PairFacts): Promise<Verdict> {
    // 1. Shared contracts. A memory event can only be the changer (it has no "uses").
    for (const [changer, user, side] of [[a, b, "a"], [b, a, "b"]] as const) {
      const hit = findContractHit(changer, user);
      if (!hit) continue;
      const breaking = hit.kind === "remove" || hit.kind === "replace";
      const bothChanging = user.contractsChanged.some((c) => contractsMatch(c.name, hit.name));
      if (breaking || bothChanging) {
        return {
          relationship: "contradicts",
          confidence: breaking ? 0.9 : 0.7,
          rationale: `${changer.author} is ${describeChange(hit)}, which the other effort ${bothChanging ? "is also changing" : "relies on"}.`,
          changer: side, contract: hit,
        };
      }
      return {
        relationship: "depends_on",
        confidence: 0.9,
        rationale: `${changer.author} is ${describeChange(hit)}, which the other effort uses.`,
        changer: side, contract: hit,
      };
    }

    // 2. Same goal.
    const sim = facts.goalSimilarity;
    if (sim >= DUPLICATE_MIN_SIMILARITY) {
      const confidence = clamp(
        0.4 + (sim - 0.5) * 3 + (facts.sharedAreas.length ? 0.15 : 0) + (facts.sharedFiles.length ? 0.1 : 0),
      );
      if (confidence >= 0.6) {
        return {
          relationship: "duplicate",
          confidence,
          rationale: b.kind === "memory"
            ? `Similar work was already merged by ${b.author}.`
            : `Both efforts appear to pursue the same goal.`,
        };
      }
    }

    // 3. Same files or areas (only meaningful between active efforts).
    if (b.kind === "card" && (facts.sharedFiles.length || facts.sharedAreas.length)) {
      const where = facts.sharedFiles.length ? facts.sharedFiles.slice(0, 3).join(", ") : facts.sharedAreas.join(", ");
      return {
        relationship: "same_area",
        confidence: facts.sharedFiles.length ? 0.6 : 0.5,
        rationale: `Both efforts are working in ${where}.`,
      };
    }

    return { relationship: "unrelated", confidence: clamp(1 - sim), rationale: "No overlap found." };
  }
}
