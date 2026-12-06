import { Suspense } from "react";
import { redirect } from "next/navigation";
import { AcAmWorkspace } from "@/components/AcAmWorkspace";
import { AppShell } from "@/components/AppShell";
import { getSession } from "@/lib/auth";
import { getWibTodayDate } from "@/lib/date";
import { getBranchPicInfo } from "@/lib/pic-contact";

async function AcAmWorkspaceLoader() {
  const session = await getSession();
  if (!session) redirect("/");
  if (session.role === "TOKO") redirect("/toko");

  const [branchInfo, todayWib] = await Promise.all([
    getBranchPicInfo(session.cabang),
    Promise.resolve(getWibTodayDate()),
  ]);

  return (
    <AppShell session={session} branchInfo={branchInfo}>
      <AcAmWorkspace session={session} initialDate={todayWib} />
    </AppShell>
  );
}

export default function AcAmPage() {
  return (
    <Suspense
      fallback={
        <div className="mx-auto max-w-5xl p-8 text-base font-bold text-zinc-700">
          Memuat data supervisi AC/AM...
        </div>
      }
    >
      <AcAmWorkspaceLoader />
    </Suspense>
  );
}
