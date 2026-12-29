import { sql } from "drizzle-orm";
import type { Executor } from "@/db/client";

/** Human-readable sequential codes (INV-00001) allocated transactionally. */
export async function nextCode(db: Executor, prefix: string, width = 5): Promise<string> {
  const res = await db.execute<{ value: number }>(sql`
    insert into counters (name, value) values (${prefix}, 1)
    on conflict (name) do update set value = counters.value + 1
    returning value`);
  const rows = (res as unknown as { rows: { value: number }[] }).rows;
  return `${prefix}-${String(rows[0].value).padStart(width, "0")}`;
}

export function rows<T>(res: unknown): T[] {
  return ((res as { rows?: T[] }).rows ?? (res as T[])) as T[];
}
