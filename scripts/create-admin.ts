/**
 * Bootstrap the first administrator (there is no public sign-up).
 *   DATABASE_URL=… APP_URL=https://… npx tsx scripts/create-admin.ts owner@company.example "Owner Name"
 * Prints a single-use invitation link (72 h). Send it through an approved private channel.
 */
import { sql } from "drizzle-orm";
import { createDb } from "../src/db/client";
import { invites, users } from "../src/db/schema";
import { randomToken, sha256 } from "../src/server/crypto";
import { appUrl } from "../src/server/auth";
import { audit } from "../src/server/audit";

(async () => {
  const [email, name] = [process.argv[2]?.trim().toLowerCase(), process.argv[3]?.trim()];
  if (!email || !name || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
    console.error('usage: npx tsx scripts/create-admin.ts <email> "<full name>"');
    process.exit(1);
  }
  const { db, close } = await createDb(process.env.DATABASE_URL, { migrate: false });
  const [existing] = await db.select().from(users).where(sql`lower(${users.email}) = ${email}`);
  if (existing) {
    console.error("A user with that email already exists.");
    process.exit(1);
  }
  const [u] = await db.insert(users).values({ email, name, role: "admin", status: "invited", allEntities: true, mfaRequired: true }).returning();
  const token = randomToken();
  await db.insert(invites).values({ tokenHash: sha256(token), email, userId: u.id, expiresAt: new Date(Date.now() + 72 * 3600_000) });
  await audit(db, null, { action: "user.bootstrap_admin_invited", targetType: "user", targetId: u.id, changes: { email } });
  console.log(`Invitation for ${email} (valid 72 hours):\n${appUrl()}/invite/${token}`);
  await close();
  process.exit(0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
