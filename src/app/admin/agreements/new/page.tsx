import { requireActor } from "@/server/session";
import { NewAgreement } from "@/views/agreements";
export const metadata = { title: "New agreement" };
export default async function Page({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  return <NewAgreement actor={await requireActor("admin")} sp={await searchParams} base="/admin" />;
}
