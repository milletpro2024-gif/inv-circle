import { requireActor } from "@/server/session";
import { StatementsView } from "@/views/shared";
export const metadata = { title: "Statements" };
export default async function Page({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  return <StatementsView actor={await requireActor("admin")} sp={await searchParams} base="/admin" />;
}
