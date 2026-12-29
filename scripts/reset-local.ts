/** Delete the local PGlite database and local storage (development only). */
import fs from "node:fs";
import path from "node:path";

if (process.env.DATABASE_URL && !process.env.DATABASE_URL.startsWith("pglite:")) {
  console.error("Refusing to reset: DATABASE_URL points at a real database.");
  process.exit(1);
}
for (const d of [process.env.PGLITE_DIR || ".data/pglite", process.env.LOCAL_STORAGE_DIR || ".data/storage"]) {
  fs.rmSync(path.resolve(d), { recursive: true, force: true });
  console.log(`removed ${d}`);
}
