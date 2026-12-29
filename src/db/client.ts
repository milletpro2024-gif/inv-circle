/**
 * Database client. Production/staging use managed PostgreSQL (e.g. Neon) via a
 * pooled connection string in DATABASE_URL. Local development and tests fall
 * back to embedded PGlite (real PostgreSQL compiled to WASM), so NUMERIC,
 * constraints and triggers behave identically.
 */
import path from "node:path";
import fs from "node:fs";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import * as schema from "./schema";

export type DB = PgDatabase<PgQueryResultHKT, typeof schema>;
export type Tx = Parameters<Parameters<DB["transaction"]>[0]>[0];
export type Executor = DB | Tx;

type Holder = { db?: Promise<DB>; close?: () => Promise<void> };
const g = globalThis as unknown as { __icDb?: Holder };
g.__icDb ??= {};

export function databaseMode(url = process.env.DATABASE_URL): "pglite" | "postgres" {
  return !url || url.startsWith("pglite:") ? "pglite" : "postgres";
}

export async function createDb(url = process.env.DATABASE_URL, opts: { migrate?: boolean } = {}): Promise<{ db: DB; close: () => Promise<void> }> {
  if (databaseMode(url) === "pglite") {
    const { PGlite } = await import("@electric-sql/pglite");
    const { drizzle } = await import("drizzle-orm/pglite");
    const memory = url === "pglite://memory";
    const dir = memory ? undefined : path.resolve(/*turbopackIgnore: true*/ process.env.PGLITE_DIR || ".data/pglite");
    if (dir) fs.mkdirSync(dir, { recursive: true });
    const client = memory ? new PGlite() : new PGlite(dir);
    await client.waitReady;
    const db = drizzle({ client, schema }) as unknown as DB;
    if (opts.migrate ?? true) {
      const { migrate } = await import("drizzle-orm/pglite/migrator");
      await migrate(db as never, { migrationsFolder: path.resolve(/*turbopackIgnore: true*/ process.cwd(), "drizzle") });
    }
    return { db, close: () => client.close() };
  }
  const { Pool } = await import("pg");
  const { drizzle } = await import("drizzle-orm/node-postgres");
  const pool = new Pool({
    connectionString: url,
    max: Number(process.env.DATABASE_POOL_MAX || 5),
    idleTimeoutMillis: 10_000,
    ssl: /sslmode=require|neon\.tech/.test(url!) ? { rejectUnauthorized: true } : undefined,
  });
  const db = drizzle({ client: pool, schema }) as unknown as DB;
  if (opts.migrate) {
    const { migrate } = await import("drizzle-orm/node-postgres/migrator");
    await migrate(db as never, { migrationsFolder: path.resolve(/*turbopackIgnore: true*/ process.cwd(), "drizzle") });
  }
  return { db, close: () => pool.end() };
}

/** Shared process-wide database handle. Local PGlite migrates itself on first use. */
export function getDb(): Promise<DB> {
  if (!g.__icDb!.db) {
    g.__icDb!.db = createDb(process.env.DATABASE_URL, { migrate: databaseMode() === "pglite" }).then(({ db, close }) => {
      g.__icDb!.close = close;
      return db;
    });
    g.__icDb!.db.catch(() => {
      g.__icDb!.db = undefined;
    });
  }
  return g.__icDb!.db;
}

/** Test hook: install a specific database as the shared handle. */
export function setDb(db: DB) {
  g.__icDb = { db: Promise.resolve(db) };
}

export async function closeDb() {
  await g.__icDb?.close?.();
  g.__icDb = {};
}

export { schema };
