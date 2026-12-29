import { requireActor } from "@/server/session";
import { CommunicationView } from "@/views/shared";
export const metadata = { title: "Queries" };
export default async function Page({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  return <CommunicationView actor={await requireActor("coordinator")} sp={await searchParams} base="/coordinator" mode="tickets" />;
}
