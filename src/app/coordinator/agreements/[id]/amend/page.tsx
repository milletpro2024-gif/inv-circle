import { requireActor } from "@/server/session";
import { AmendAgreement } from "@/views/agreements";
export const metadata = { title: "Amend agreement" };
export default async function Page({ params }: { params: Promise<{ id: string }> }) {
  return <AmendAgreement actor={await requireActor("coordinator")} id={(await params).id} base="/coordinator" />;
}
