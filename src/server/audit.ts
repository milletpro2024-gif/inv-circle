/**
 * Append-only, hash-chained audit trail. Each record's hash covers its content
 * and the previous record's hash, so any tampering breaks the chain
 * (verifiable with verifyAuditChain). UPDATE/DELETE are blocked by trigger.
 */
import { asc, desc, sql } from "drizzle-orm";
import type { Executor } from "@/db/client";
import { auditLogs } from "@/db/schema";
import { sha256 } from "./crypto";
import type { Actor } from "./rbac";

const REDACT = /(password|secret|token|account_?number|bankAccount|idNumber|mfa)/i;

export function redact(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redact);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = REDACT.test(k) && !/last4|masked/i.test(k) ? "[redacted]" : redact(v);
    }
    return out;
  }
  return value;
}

export interface AuditInput {
  action: string;
  targetType: string;
  targetId?: string | null;
  investorId?: string | null;
  changes?: { before?: unknown; after?: unknown; fields?: string[] } | Record<string, unknown> | null;
  approvalRequestId?: string | null;
  reason?: string | null;
}

function canonical(row: Record<string, unknown>): string {
  return JSON.stringify(row, Object.keys(row).sort());
}

export async function audit(db: Executor, actor: Actor | null, input: AuditInput): Promise<void> {
  // Serialise chain appends across concurrent transactions.
  await db.execute(sql`select pg_advisory_xact_lock(724001)`);
  const [prev] = await db.select({ hash: auditLogs.hash }).from(auditLogs).orderBy(desc(auditLogs.id)).limit(1);
  const createdAt = new Date();
  const body = {
    actorId: actor?.userId ?? null,
    actorRole: actor?.role ?? "system",
    action: input.action,
    targetType: input.targetType,
    targetId: input.targetId ?? null,
    investorId: input.investorId ?? null,
    changes: input.changes ? redact(input.changes) : null,
    approvalRequestId: input.approvalRequestId ?? null,
    reason: input.reason ?? null,
    ip: actor?.ip ?? null,
    userAgent: actor?.userAgent ? actor.userAgent.slice(0, 300) : null,
    requestId: actor?.requestId ?? null,
    createdAt: createdAt.toISOString(),
  };
  const prevHash = prev?.hash ?? "GENESIS";
  const hash = sha256(prevHash + canonical(body));
  await db.insert(auditLogs).values({ ...body, createdAt, prevHash, hash } as typeof auditLogs.$inferInsert);
}

export async function verifyAuditChain(db: Executor): Promise<{ ok: boolean; checked: number; brokenAt?: number }> {
  const rows = await db.select().from(auditLogs).orderBy(asc(auditLogs.id));
  let prev = "GENESIS";
  for (const r of rows) {
    const body = {
      actorId: r.actorId,
      actorRole: r.actorRole,
      action: r.action,
      targetType: r.targetType,
      targetId: r.targetId,
      investorId: r.investorId,
      changes: r.changes,
      approvalRequestId: r.approvalRequestId,
      reason: r.reason,
      ip: r.ip,
      userAgent: r.userAgent,
      requestId: r.requestId,
      createdAt: r.createdAt.toISOString(),
    };
    if (r.prevHash !== prev || sha256(prev + canonical(body)) !== r.hash) return { ok: false, checked: rows.length, brokenAt: r.id };
    prev = r.hash;
  }
  return { ok: true, checked: rows.length };
}

/** Field-level diff for audit records. */
export function diff(before: Record<string, unknown> | null | undefined, after: Record<string, unknown>) {
  const fields: string[] = [];
  const b: Record<string, unknown> = {};
  const a: Record<string, unknown> = {};
  for (const k of Object.keys(after)) {
    const bv = before?.[k];
    const av = after[k];
    if (JSON.stringify(bv) !== JSON.stringify(av)) {
      fields.push(k);
      b[k] = bv;
      a[k] = av;
    }
  }
  return { fields, before: b, after: a };
}
