import pg from "pg";
import pgvector from "pgvector";

export const DATABASE_URL = process.env.DATABASE_URL ?? "postgres://localhost:5432/concord";

// Vectors are only written and compared in SQL, never read back, so no type parser is needed.
export const pool = new pg.Pool({ connectionString: DATABASE_URL });

export function toVector(v: number[] | null): string | null {
  return v ? pgvector.toSql(v) : null;
}
