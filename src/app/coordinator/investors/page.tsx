import { requireActor } from "@/server/session";
import { InvestorsList } from "@/views/investors";
export const metadata = { title: "Investors" };
export default async function Page({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  return <InvestorsList actor={await requireActor("coordinator")} sp={await searchParams} base="/coordinator" />;
}
