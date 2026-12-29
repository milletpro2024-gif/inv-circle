import { requireActor } from "@/server/session";
import { CommunicationView } from "@/views/shared";
export const metadata = { title: "Communication" };
export default async function Page({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  return <CommunicationView actor={await requireActor("admin")} sp={await searchParams} base="/admin" />;
}
