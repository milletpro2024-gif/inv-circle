import { requireActor } from "@/server/session";
import { NewInvestor } from "@/views/investors";
export const metadata = { title: "New investor" };
export default async function Page() {
  return <NewInvestor actor={await requireActor("admin")} base="/admin" />;
}
