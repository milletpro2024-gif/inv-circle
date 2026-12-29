import { requireActor } from "@/server/session";
import { TasksView } from "@/views/tasks";
export const metadata = { title: "Tasks" };
export default async function Page({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  return <TasksView actor={await requireActor("coordinator")} sp={await searchParams} base="/coordinator" />;
}
