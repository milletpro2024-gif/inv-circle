import { requireActor } from "@/server/session";
import { InvestorDetail } from "@/views/investors";
export const metadata = { title: "Investor" };
export default async function Page({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  return <InvestorDetail actor={await requireActor("coordinator")} id={(await params).id} sp={await searchParams} base="/coordinator" />;
}
