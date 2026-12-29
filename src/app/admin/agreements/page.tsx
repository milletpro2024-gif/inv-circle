import { requireActor } from "@/server/session";
import { AgreementsList } from "@/views/agreements";
export const metadata = { title: "Agreements" };
export default async function Page({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  return <AgreementsList actor={await requireActor("admin")} sp={await searchParams} base="/admin" />;
}
