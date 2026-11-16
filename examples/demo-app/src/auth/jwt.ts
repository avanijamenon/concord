// Stateless JWT auth (HS256). Clients send `Authorization: Bearer <jwt>`.
import { createHmac } from "node:crypto";

const SECRET = process.env.JWT_SECRET ?? "dev-only-secret";

export interface Claims { sub: string; role: "user" | "admin"; exp: number }

export function verifyJwt(token: string): Claims | null {
  const [h, p, sig] = token.split(".");
  const expected = createHmac("sha256", SECRET).update(`${h}.${p}`).digest("base64url");
  if (sig !== expected) return null;
  const claims = JSON.parse(Buffer.from(p, "base64url").toString()) as Claims;
  return claims.exp * 1000 > Date.now() ? claims : null;
}
