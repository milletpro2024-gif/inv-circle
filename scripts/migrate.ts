/** Apply SQL migrations (drizzle/) to DATABASE_URL, or to local PGlite when unset. */
import { createDb, databaseMode } from "../src/db/client";
import { bootstrapSystem } from "../src/server/bootstrap";

(async () => {
  const mode = databaseMode();
  console.log(`[migrate] target: ${mode === "pglite" ? `PGlite (${process.env.PGLITE_DIR || ".data/pglite"})` : "PostgreSQL (DATABASE_URL)"}`);
  const { db, close } = await createDb(process.env.DATABASE_URL, { migrate: true });
  await bootstrapSystem(db);
  console.log("[migrate] migrations applied; chart of accounts, settings and default approval policies ensured.");
  await close();
  process.exit(0);
})().catch((e) => {
  console.error("[migrate] failed:", e);
  process.exit(1);
});
