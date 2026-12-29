import { api, body } from "@/server/api";
import { generateSchedule, validateTerms } from "@/domain/interest";
import { invalid } from "@/server/errors";

export const runtime = "nodejs";

/** POST /api/v1/projections — non-posting projection/simulation for arbitrary terms. */
export const POST = api(async ({ req }) => {
  const b = await body<{ terms: unknown }>(req);
  const v = validateTerms(b.terms);
  if (!v.ok) throw invalid("Terms are invalid.", v.errors);
  return { warnings: v.warnings, schedule: generateSchedule(v.terms!, { trusted: true }) };
}, { permission: ["simulator.use", "agreements.view"], rate: 120 });
