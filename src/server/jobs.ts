/**
 * Bounded, idempotent background processing for serverless schedules.
 * - A run is claimed transactionally per (job, business date) with a lease
 * - Work proceeds in small batches with a persisted cursor; if the time budget
 *   is exhausted the run is left "partial" and the next invocation resumes
 * - Failures are recorded with attempts; reruns are authorised and audited
 * - Missed days are caught up because accruals are cumulative from the last
 *   accrual date and every posting has a unique key
 */
import crypto from "node:crypto";
import { and, asc, eq, gt, inArray, isNull, lte, sql, desc, lt } from "drizzle-orm";
import type { DB } from "@/db/client";
import { documents, fundingAgreements, jobRuns, scheduleInstalments, supportTickets } from "@/db/schema";
import { addDays, today, type BizDate } from "@/domain/dates";
import { moneyStr } from "@/domain/money";
import { accrueAgreement, postDueFees, postOverdueCharges } from "./accruals";
import { LIVE_STATUSES, refreshAgreementStatus, refreshInstalments } from "./agreements";
import { dispatchNotifications, emit, processOutbox } from "./notifications";
import { rows } from "./ids";

export type JobName = "daily" | "dispatch";

export interface JobContext {
  runId: string;
  cursor: string | null;
  deadline: number;
  setCursor(c: string | null): Promise<void>;
  addProcessed(n: number): void;
}

const LEASE_MS = 5 * 60_000;

export async function runJob(
  db: DB,
  job: JobName,
  runKey: string,
  businessDate: BizDate,
  fn: (ctx: JobContext) => Promise<{ done: boolean; detail?: unknown }>,
  opts: { triggeredBy?: string; force?: boolean; budgetMs?: number } = {},
) {
  const worker = crypto.randomUUID();
  const claimed = rows<{ id: string; cursor: string | null; attempts: number; processed: number }>(
    await db.execute(sql`
      insert into job_runs (job, run_key, business_date, status, attempts, lease_until, locked_by, triggered_by)
      values (${job}, ${runKey}, ${businessDate}, 'running', 1, now() + make_interval(secs => ${LEASE_MS / 1000}), ${worker}, ${opts.triggeredBy ?? "schedule"})
      on conflict (job, run_key) do update set
        status = 'running', attempts = job_runs.attempts + 1,
        lease_until = now() + make_interval(secs => ${LEASE_MS / 1000}), locked_by = ${worker},
        triggered_by = ${opts.triggeredBy ?? "schedule"}, error = null,
        cursor = case when ${opts.force ?? false} then null else job_runs.cursor end
      where (job_runs.status in ('failed','partial') or (job_runs.status = 'running' and job_runs.lease_until < now()) or ${opts.force ?? false})
        and job_runs.status <> 'dead'
      returning id, cursor, attempts, processed`),
  );
  if (!claimed.length) {
    const [existing] = await db.select().from(jobRuns).where(and(eq(jobRuns.job, job), eq(jobRuns.runKey, runKey)));
    return { skipped: true, reason: existing?.status === "succeeded" ? "already succeeded" : "locked by another worker", run: existing };
  }
  const run = claimed[0];
  let processed = run.processed;
  let cursor = run.cursor;
  const ctx: JobContext = {
    runId: run.id,
    cursor,
    deadline: Date.now() + (opts.budgetMs ?? 45_000),
    async setCursor(c) {
      cursor = c;
      await db.update(jobRuns).set({ cursor: c, processed, leaseUntil: new Date(Date.now() + LEASE_MS) }).where(and(eq(jobRuns.id, run.id), eq(jobRuns.lockedBy, worker)));
    },
    addProcessed(n) {
      processed += n;
    },
  };
  try {
    const res = await fn(ctx);
    await db
      .update(jobRuns)
      .set({ status: res.done ? "succeeded" : "partial", processed, cursor: res.done ? null : cursor, finishedAt: new Date(), leaseUntil: null, detail: (res.detail ?? null) as never })
      .where(eq(jobRuns.id, run.id));
    return { skipped: false, runId: run.id, done: res.done, processed, detail: res.detail };
  } catch (e) {
    const dead = run.attempts >= 5;
    await db
      .update(jobRuns)
      .set({ status: dead ? "dead" : "failed", error: String((e as Error).stack ?? e).slice(0, 2000), finishedAt: new Date(), leaseUntil: null, processed, cursor })
      .where(eq(jobRuns.id, run.id));
    return { skipped: false, runId: run.id, done: false, processed, error: (e as Error).message };
  }
}

/** Per-agreement daily processing in its own transaction (one failure doesn't block others). */
export async function processAgreementDay(db: DB, agreementId: string, businessDate: BizDate) {
  return db.transaction(async (tx) => {
    // accrue through the day before the business date (interval [last, businessDate))
    const n1 = await accrueAgreement(tx, agreementId, businessDate);
    const n2 = await postDueFees(tx, agreementId, businessDate);
    await refreshInstalments(tx, agreementId, businessDate);
    const n3 = await postOverdueCharges(tx, agreementId, businessDate);
    await refreshAgreementStatus(tx, agreementId, businessDate);
    // reminders (unique event keys prevent duplicates across reruns)
    const [a] = await tx.select().from(fundingAgreements).where(eq(fundingAgreements.id, agreementId));
    const upcoming = await tx
      .select()
      .from(scheduleInstalments)
      .where(and(eq(scheduleInstalments.agreementId, agreementId), inArray(scheduleInstalments.status, ["upcoming", "due", "partially_paid"]), gt(scheduleInstalments.dueDate, businessDate), lte(scheduleInstalments.dueDate, addDays(businessDate, 7))));
    for (const i of upcoming) {
      await emit(tx, "instalment.upcoming", `${i.id}:7d`, {
        investorId: a.investorId,
        agreementId,
        audience: ["investor", "coordinators"],
        title: `Upcoming repayment on ${i.dueDate} — ${a.code}`,
        body: `Instalment #${i.seq} of ${moneyStr(i.totalDue, a.currency)} ${a.currency} (principal ${i.principalDue}, interest ${i.interestDue}) is scheduled for ${i.dueDate}.`,
        links: { investor: `/portal/agreements/${agreementId}`, coordinators: `/coordinator/agreements/${agreementId}` },
      });
    }
    const overdue = await tx.select().from(scheduleInstalments).where(and(eq(scheduleInstalments.agreementId, agreementId), eq(scheduleInstalments.status, "overdue")));
    for (const i of overdue) {
      await emit(tx, "instalment.overdue", `${i.id}:${i.dueDate}`, {
        investorId: a.investorId,
        agreementId,
        audience: ["coordinators", "admins"],
        title: `Overdue instalment — ${a.code} #${i.seq}`,
        body: `Instalment #${i.seq} due ${i.dueDate} is overdue.`,
        link: `/admin/agreements/${agreementId}`,
      });
    }
    if (a.maturityDate && a.maturityDate > businessDate) {
      for (const days of [30, 7]) {
        if (a.maturityDate <= addDays(businessDate, days)) {
          await emit(tx, "agreement.maturing", `${agreementId}:${days}d`, {
            investorId: a.investorId,
            agreementId,
            audience: ["investor", "coordinators", "admins"],
            title: `${a.code} matures on ${a.maturityDate}`,
            body: `Agreement ${a.code} reaches maturity on ${a.maturityDate}.`,
            links: { investor: `/portal/agreements/${agreementId}`, coordinators: `/coordinator/agreements/${agreementId}`, admins: `/admin/agreements/${agreementId}` },
          });
          break;
        }
      }
    }
    return n1 + n2 + n3;
  });
}

export async function runDailyJob(db: DB, businessDate: BizDate = today(), opts: { triggeredBy?: string; force?: boolean; budgetMs?: number } = {}) {
  return runJob(
    db,
    "daily",
    businessDate,
    businessDate,
    async (ctx) => {
      const failures: { agreementId: string; error: string }[] = [];
      let cursor = ctx.cursor;
      let postings = 0;
      for (;;) {
        const batch = await db
          .select({ id: fundingAgreements.id })
          .from(fundingAgreements)
          .where(and(inArray(fundingAgreements.status, [...LIVE_STATUSES, "funding_pending"]), cursor ? gt(fundingAgreements.id, cursor) : undefined))
          .orderBy(asc(fundingAgreements.id))
          .limit(25);
        if (!batch.length) break;
        for (const b of batch) {
          try {
            postings += await processAgreementDay(db, b.id, businessDate);
          } catch (e) {
            failures.push({ agreementId: b.id, error: (e as Error).message });
          }
          ctx.addProcessed(1);
          cursor = b.id;
        }
        await ctx.setCursor(cursor);
        if (Date.now() > ctx.deadline) return { done: false, detail: { postings, failures, note: "time budget reached; will resume" } };
      }
      // SLA escalation
      const breached = await db
        .select()
        .from(supportTickets)
        .where(and(inArray(supportTickets.status, ["open", "in_progress"]), lt(supportTickets.slaDueAt, new Date()), isNull(supportTickets.escalatedAt)));
      for (const t of breached) {
        await db.update(supportTickets).set({ escalatedAt: new Date(), priority: t.priority === "urgent" ? "urgent" : "high" }).where(eq(supportTickets.id, t.id));
        await emit(db, "ticket.updated", `${t.id}:escalated`, {
          audience: ["admins"],
          investorId: t.investorId,
          title: `Ticket ${t.code} escalated (SLA breached)`,
          body: `${t.subject} passed its response SLA and was escalated to admins.`,
          link: `/admin/communication?ticket=${t.id}`,
        });
      }
      // Document expiry reminders
      const expiring = await db
        .select()
        .from(documents)
        .where(and(eq(documents.status, "active"), lte(documents.expiresOn, addDays(businessDate, 30)), gt(documents.expiresOn, businessDate)));
      for (const d of expiring) {
        await emit(db, "document.added", `${d.id}:expiry:${d.expiresOn}`, {
          investorId: d.investorId,
          audience: ["coordinators", "admins"],
          title: `Document expiring: ${d.title}`,
          body: `${d.title} expires on ${d.expiresOn}. Request an updated copy.`,
          link: `/admin/documents`,
        });
      }
      if (failures.length) throw new Error(`${failures.length} agreement(s) failed: ${failures.map((f) => `${f.agreementId}: ${f.error}`).join("; ").slice(0, 1500)}`);
      return { done: true, detail: { postings, escalated: breached.length, expiring: expiring.length } };
    },
    opts,
  );
}

export async function runDispatchJob(db: DB, opts: { triggeredBy?: string } = {}) {
  const key = new Date().toISOString().slice(0, 16); // per-minute run key
  return runJob(
    db,
    "dispatch",
    key,
    today(),
    async () => {
      const o = await processOutbox(db, 100);
      const d = await dispatchNotifications(db, 100);
      return { done: true, detail: { outbox: o, delivery: d } };
    },
    opts,
  );
}

export async function recentJobRuns(db: DB, limit = 30) {
  return db.select().from(jobRuns).orderBy(desc(jobRuns.startedAt)).limit(limit);
}
