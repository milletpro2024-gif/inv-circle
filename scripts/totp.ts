/**
 * Development helper: print the current TOTP code for a seeded local admin.
 * Reads the secret from .data/demo-credentials.txt (never opens the database,
 * so it is safe to run while the dev server holds the local PGlite files).
 */
import fs from "node:fs";
import path from "node:path";
import { totpCode } from "../src/server/crypto";

const email = process.argv[2];
if (!email) {
  console.error("usage: npm run totp -- <email>");
  process.exit(1);
}
const file = path.resolve(".data/demo-credentials.txt");
if (!fs.existsSync(file)) {
  console.error("No local demo credentials found. Run npm run setup first.");
  process.exit(1);
}
const line = fs.readFileSync(file, "utf8").split(/\r?\n/).find((l) => l.split(/\s+/)[1]?.toLowerCase() === email.toLowerCase());
const secret = line?.match(/TOTP secret: ([A-Z2-7]+)/)?.[1];
if (!secret) {
  console.error("No TOTP secret recorded for that user.");
  process.exit(1);
}
console.log(totpCode(secret));
