import { redirect } from "next/navigation";
import { requireActor } from "@/server/session";

// Notifications are not shown in the investor portal.
export default async function Page() {
  await requireActor("user");
  redirect("/portal/overview");
}
