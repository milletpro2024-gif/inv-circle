import { requireActor } from "@/server/session";
import { CoordinatorOverview } from "@/views/dashboards";
export const metadata = { title: "Overview" };
export default async function Page() {
  return <CoordinatorOverview actor={await requireActor("coordinator")} />;
}
