import type { Executor } from "@/db/client";
import { approvalPolicies, settings } from "@/db/schema";
import { seedChartOfAccounts } from "./ledger";

/** Idempotent system setup: chart of accounts, default settings and approval policies. */
export async function bootstrapSystem(db: Executor) {
  await seedChartOfAccounts(db);
  const defaults: Record<string, unknown> = {
    "org.name": "Akshara Enterprises",
    "display.currency": "INR",
    "display.timezone": "Asia/Kolkata",
    "tickets.slaHours": { low: 72, normal: 48, high: 24, urgent: 8 },
    "documents.maxUploadMb": 10,
    "documents.allowedTypes": ["application/pdf", "image/png", "image/jpeg", "text/csv", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"],
    "mfa.requiredForCoordinators": false,
    "mfa.requiredForUsers": false,
  };
  for (const [key, value] of Object.entries(defaults)) {
    await db.insert(settings).values({ key, value: value as never }).onConflictDoNothing();
  }
  const existing = await db.select().from(approvalPolicies);
  if (!existing.length) {
    await db.insert(approvalPolicies).values([
      { action: "payment_post", minAmount: "0", requiredApprovals: 1 },
      { action: "payment_post", minAmount: "5000000", requiredApprovals: 2 },
      { action: "agreement_create", minAmount: "0", requiredApprovals: 1 },
      { action: "agreement_create", minAmount: "10000000", requiredApprovals: 2 },
      { action: "adjustment", minAmount: "0", requiredApprovals: 2 },
      { action: "reversal", minAmount: "0", requiredApprovals: 1 },
      { action: "backdated_entry", minAmount: "0", requiredApprovals: 1 },
    ]);
  }
}
