import { getDb } from "@/db/client";
import { requireActor } from "@/server/session";
import { coordinatorProfileFor } from "@/server/communication";
import { CommunicationView } from "@/views/shared";
import { Card, EmptyState, humanize, DateText } from "@/components/ui";
import { Mail, Phone } from "lucide-react";

export const metadata = { title: "My coordinator" };

export default async function Page({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const actor = await requireActor("user");
  const db = await getDb();
  const investorId = actor.memberships[0]?.investorId;
  const coords = investorId ? await coordinatorProfileFor(db, actor, investorId) : [];
  return (
    <>
      <div className="mb-6 grid gap-4 md:grid-cols-2 xl:grid-cols-3">
        {coords.length ? (
          coords.map((c) => (
            <Card key={c.id + c.role}>
              <p className="label">{humanize(c.role)} coordinator</p>
              <p className="mt-1 text-lg font-semibold">{c.name}</p>
              <p className="text-sm text-muted">{c.title ?? "Relationship coordinator"}{c.effectiveTo && <> · covering until <DateText value={c.effectiveTo} /></>}</p>
              <p className="mt-3 flex items-center gap-2 text-sm"><Mail size={14} aria-hidden /> <a className="text-cyan" href={`mailto:${c.email}`}>{c.email}</a></p>
              {c.phone && <p className="mt-1 flex items-center gap-2 text-sm"><Phone size={14} aria-hidden /> {c.phone}</p>}
            </Card>
          ))
        ) : (
          <EmptyState title="No coordinator assigned yet" body="You can still message the Investors Circle team below." />
        )}
      </div>
      <CommunicationView actor={actor} sp={await searchParams} base="/portal" mode="threads" />
    </>
  );
}
