import { requireActor } from "@/server/session";
import { ReportsView } from "@/views/shared";
export const metadata = { title: "Reports" };
export default async function Page({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  return <ReportsView actor={await requireActor("admin")} sp={await searchParams} base="/admin" />;
}
