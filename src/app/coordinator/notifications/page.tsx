import { requireActor } from "@/server/session";
import { NotificationsView } from "@/views/shared";
export const metadata = { title: "Notifications" };
export default async function Page() {
  return <NotificationsView actor={await requireActor("coordinator")} />;
}
