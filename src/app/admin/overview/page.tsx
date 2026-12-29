import { requireActor } from "@/server/session";
import { AdminOverview } from "@/views/dashboards";
export const metadata = { title: "Command centre" };
export default async function Page({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  return <AdminOverview actor={await requireActor("admin")} sp={await searchParams} />;
}
