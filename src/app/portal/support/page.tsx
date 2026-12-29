import { requireActor } from "@/server/session";
import { CommunicationView } from "@/views/shared";
export const metadata = { title: "Support" };
export default async function Page({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  return <CommunicationView actor={await requireActor("user")} sp={await searchParams} base="/portal" mode="tickets" />;
}
