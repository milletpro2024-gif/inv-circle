import { requireActor } from "@/server/session";
import { AgreementDetail } from "@/views/agreements";
export const metadata = { title: "Agreement" };
export default async function Page({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  return <AgreementDetail actor={await requireActor("coordinator")} id={(await params).id} sp={await searchParams} base="/coordinator" />;
}
