import { Suspense } from "react";
import { redirect } from "next/navigation";
import { AppShell } from "@/components/AppShell";
import { TokoWorkspace } from "@/components/TokoWorkspace";
import { getSession } from "@/lib/auth";
import { getWibTodayDate } from "@/lib/date";
import { getBranchPicInfo } from "@/lib/pic-contact";

async function TokoWorkspaceLoader() {
  const session = await getSession();
  if (!session) redirect("/");
  if (session.role !== "TOKO") redirect("/ac-am");

  const [branchInfo, todayWib] = await Promise.all([
    getBranchPicInfo(session.cabang),
    Promise.resolve(getWibTodayDate()),
  ]);

  return (
    <AppShell session={session} branchInfo={branchInfo}>
      <TokoWorkspace session={session} initialDate={todayWib} />
    </AppShell>
  );
}

export default function TokoPage() {
  return (
    <Suspense
      fallback={
        <div className="mx-auto max-w-5xl p-8 text-base font-bold text-zinc-700">
          Memuat ruang kerja toko...
        </div>
      }
    >
      <TokoWorkspaceLoader />
    </Suspense>
  );
}
