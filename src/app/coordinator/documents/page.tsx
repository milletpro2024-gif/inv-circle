import { requireActor } from "@/server/session";
import { DocumentsView } from "@/views/shared";
export const metadata = { title: "Documents" };
export default async function Page({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  return <DocumentsView actor={await requireActor("coordinator")} sp={await searchParams} base="/coordinator" />;
}
