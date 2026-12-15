import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

const here = dirname(fileURLToPath(import.meta.url));

export const DEFAULT_URL = process.env.DATABASE_URL ?? "postgres://ledger:ledger@127.0.0.1:55432/ledger";

// bigint columns come back as strings by default; amounts here are safe integers (cents), so parse them.
pg.types.setTypeParser(20, (v) => {
  const n = Number(v);
  if (!Number.isSafeInteger(n)) throw new Error(`bigint ${v} is outside the safe integer range`);
  return n;
});

export function createPool(url = DEFAULT_URL, max = 20): pg.Pool {
  return new pg.Pool({ connectionString: url, max });
}

export async function migrate(pool: pg.Pool): Promise<void> {
  const sql = readFileSync(join(here, "..", "sql", "001_schema.sql"), "utf8");
  await pool.query(sql);
}

/** Codes Postgres uses for "try the whole transaction again". */
const RETRYABLE = new Set(["40001", "40P01"]);

export async function withTx<T>(pool: pg.Pool, fn: (c: pg.PoolClient) => Promise<T>, attempts = 5): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const result = await fn(client);
      await client.query("COMMIT");
      return result;
    } catch (err) {
      await client.query("ROLLBACK").catch(() => undefined);
      const code = (err as { code?: string }).code;
      if (code && RETRYABLE.has(code) && attempt < attempts) continue;
      throw err;
    } finally {
      client.release();
    }
  }
}

/** Create a throwaway database (for tests and the evaluation) and return its URL. */
export async function freshDatabase(name: string, baseUrl = DEFAULT_URL): Promise<string> {
  const admin = new pg.Client({ connectionString: baseUrl });
  await admin.connect();
  try {
    await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    await admin.query(`CREATE DATABASE ${name}`);
  } finally {
    await admin.end();
  }
  const url = new URL(baseUrl);
  url.pathname = `/${name}`;
  return url.toString();
}
