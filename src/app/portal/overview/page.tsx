import { requireActor } from "@/server/session";
import { PortalOverview } from "@/views/dashboards";
export const metadata = { title: "Overview" };
export default async function Page({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  return <PortalOverview actor={await requireActor("user")} sp={await searchParams} />;
}
