import { api } from "@/server/api";
import { getAgreement } from "@/server/agreements";

export const runtime = "nodejs";

export const GET = api<{ id: string }>(async ({ db, actor }, { id }) => {
  const d = await getAgreement(db, actor, id);
  return { agreement: d.agreement, terms: d.terms, versions: d.versions, balances: d.balances, rates: d.rates, instalments: d.instalments, history: d.history };
}, { permission: ["agreements.view"] });
