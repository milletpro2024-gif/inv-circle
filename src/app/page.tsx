import { redirect } from "next/navigation";
import { currentActor, homeFor } from "@/server/session";

export default async function Home() {
  const a = await currentActor();
  redirect(a ? homeFor(a.role) : "/login");
}
