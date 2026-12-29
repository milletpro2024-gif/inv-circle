import { createDb, setDb, type DB } from "@/db/client";
import { businessEntities, users } from "@/db/schema";
import { bootstrapSystem } from "@/server/bootstrap";
import { loadActor, type Actor, type Role } from "@/server/rbac";
import { hashPassword } from "@/server/crypto";
import type { AgreementTerms } from "@/domain/interest";

export async function makeTestDb() {
  const { db, close } = await createDb("pglite://memory", { migrate: true });
  setDb(db);
  await bootstrapSystem(db);
  const [entity] = await db.insert(businessEntities).values({ code: "AE-HQ", name: "Akshara Enterprises Pvt Ltd" }).returning();
  const [entity2] = await db.insert(businessEntities).values({ code: "AE-INFRA", name: "Akshara Infra Division", kind: "division" }).returning();
  return { db, close, entity, entity2 };
}

let pw: string | null = null;
export async function mkUser(db: DB, role: Role, name: string, extra: Partial<typeof users.$inferInsert> = {}) {
  pw ??= await hashPassword("Test-Password-123!");
  const [u] = await db
    .insert(users)
    .values({ email: `${name.toLowerCase().replace(/\s+/g, ".")}@example.test`, name, role, status: "active", passwordHash: pw, allEntities: role === "admin", ...extra })
    .returning();
  return u;
}

export async function actor(db: DB, userId: string): Promise<Actor> {
  const a = await loadActor(db, userId, { ip: "127.0.0.1", userAgent: "vitest" });
  if (!a) throw new Error("actor not active");
  return a;
}

export function baseTerms(over: Partial<AgreementTerms> = {}): AgreementTerms {
  return {
    currency: "INR",
    principal: "1000000",
    startDate: "2026-01-01",
    maturityDate: "2027-01-01",
    interest: { basis: "reducing_balance", dayCount: "ACT_365F", regime: { kind: "fixed", rate: "0.12" }, compounding: "none", accrual: "daily", interestPayment: "periodic" },
    repayment: { pattern: "interest_only", frequency: "quarterly", businessDay: "none", endOfMonth: false, allocationOrder: ["fees", "penalty", "interest", "principal"] },
    ...over,
  };
}
