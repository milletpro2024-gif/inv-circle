import { desc } from "drizzle-orm";
import { api, fileResponse } from "@/server/api";
import { auditLogs } from "@/db/schema";
import { toCsv } from "@/server/exporters";
import { audit } from "@/server/audit";

export const runtime = "nodejs";

export const GET = api(async ({ db, actor }) => {
  const rows = await db.select().from(auditLogs).orderBy(desc(auditLogs.id)).limit(20000);
  await audit(db, actor, { action: "audit.exported", targetType: "audit", targetId: null, changes: { rows: rows.length } });
  return fileResponse(
    toCsv(
      [{ key: "id", label: "id" }, { key: "createdAt", label: "time" }, { key: "actorId", label: "actor" }, { key: "actorRole", label: "role" }, { key: "action", label: "action" }, { key: "targetType", label: "target_type" }, { key: "targetId", label: "target_id" }, { key: "reason", label: "reason" }, { key: "changes", label: "changes" }, { key: "ip", label: "ip" }, { key: "hash", label: "hash" }, { key: "prevHash", label: "prev_hash" }],
      rows.map((r) => ({ ...r, createdAt: r.createdAt.toISOString(), changes: r.changes ? JSON.stringify(r.changes) : "" })),
    ),
    `audit-${new Date().toISOString().slice(0, 10)}.csv`,
    "text/csv; charset=utf-8",
  );
}, { permission: ["audit.view"], rate: 10 });
