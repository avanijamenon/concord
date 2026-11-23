// Types shared by the Concord connector and server.
// Nothing here carries transcript content: only derived work summaries.

export type CardStatus = "exploring" | "building" | "in_review" | "merged" | "abandoned";
export const CARD_STATUSES: CardStatus[] = ["exploring", "building", "in_review", "merged", "abandoned"];

/** How a session changes a shared contract (API, schema, type, config). */
export type ContractChangeKind = "add" | "modify" | "rename" | "remove" | "replace";
export const CONTRACT_CHANGE_KINDS: ContractChangeKind[] = ["add", "modify", "rename", "remove", "replace"];

export interface ContractChange {
  /** Stable name, e.g. "Order.total", "POST /api/login", "auth:jwt". */
  name: string;
  kind: ContractChangeKind;
  /** For renames/replacements: the new name or mechanism, e.g. "Order.amount". */
  to?: string;
}

/** What a session sends to describe its work. Written in neutral words, never quoting the author. */
export interface WorkCardInput {
  goal: string;
  areas: string[];
  files: string[];
  contractsUsed: string[];
  contractsChanged: ContractChange[];
  status: CardStatus;
}

export interface WorkCard extends WorkCardInput {
  id: string;
  sessionId: string;
  author: string;
  hidden: boolean;
  /** True for a placeholder the server created because the session edited files without sharing a card. */
  auto: boolean;
  updatedAt: string;
  /** True when the card's session has been idle long enough that the card no longer counts for teammates. */
  stale?: boolean;
}

export type Relationship = "duplicate" | "depends_on" | "contradicts" | "same_area" | "unrelated";
export type Tier = "info" | "heads_up" | "decision" | "conflict";
export type Feedback = "useful" | "not_relevant" | "known_fine";

/** An alert as seen by one party. `other` describes the counterpart effort. */
export interface AlertView {
  id: string;
  tier: Tier;
  relationship: Relationship;
  confidence: number;
  rationale: string;
  /** What this recipient should know or do. */
  message: string;
  other: { kind: "card" | "memory"; author: string; goal: string; status: string };
  updatedAt: string;
}

export interface Briefing {
  sessionId: string;
  me: string;
  activeEfforts: { author: string; goal: string; areas: string[]; status: string; mine: boolean }[];
  recentMerges: { summary: string; areas: string[]; at: string }[];
  pendingAlerts: AlertView[];
  hasCard: boolean;
}

export interface CheckRequest {
  sessionId: string;
  files?: string[];
  contracts?: string[];
  goal?: string;
}

export interface CheckResult {
  /** Other active efforts that claim the same files or areas. */
  claims: { author: string; goal: string; overlap: string[] }[];
  /** Recent changes to the contracts asked about. */
  contractChanges: { author: string; contract: ContractChange; status: string }[];
  /** Goal look-alikes in active work and project memory (only when a goal is given). */
  similar: { kind: "card" | "memory"; author: string; goal: string; similarity: number }[];
  /** Teammates' recent merges that touched the same files (each reported once per session). */
  recentMerges: { author: string; summary: string; files: string[]; at: string }[];
  pendingAlerts: AlertView[];
}

/** Top-level directory pair used as an "area", e.g. src/billing/x.ts -> "src/billing". */
export function areaOf(file: string): string {
  const parts = file.replace(/^\.\//, "").split("/").filter(Boolean);
  if (parts.length <= 1) return ".";
  if (parts.length === 2) return parts[0];
  return `${parts[0]}/${parts[1]}`;
}
