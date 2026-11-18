import { createHash, randomBytes, randomInt } from "node:crypto";

/** Tokens and invite codes are stored only as SHA-256 hashes. */
export const hashSecret = (s: string) => createHash("sha256").update(s).digest("hex");

/** Member API token, e.g. "cc_live_<32 hex>". */
export const newToken = () => `cc_live_${randomBytes(24).toString("hex")}`;

// Crockford base32 without ambiguous characters, grouped for reading aloud: "K7QD2-M9XWB".
const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
export function newInviteCode(): string {
  const chars = Array.from({ length: 10 }, () => ALPHABET[randomInt(ALPHABET.length)]);
  return `${chars.slice(0, 5).join("")}-${chars.slice(5).join("")}`;
}
export const normalizeInviteCode = (c: string) => c.toUpperCase().replace(/[^0-9A-Z]/g, "").replace(/(.{5})(.{5})/, "$1-$2");
