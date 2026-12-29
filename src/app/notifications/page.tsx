import { redirect } from "next/navigation";
import { requireActor } from "@/server/session";

export default async function Notifications() {
  const a = await requireActor();
  redirect(a.role === "admin" ? "/admin/notifications" : a.role === "coordinator" ? "/coordinator/notifications" : "/portal/notifications");
}
