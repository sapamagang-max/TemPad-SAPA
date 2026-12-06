import { Suspense } from "react";
import { redirect } from "next/navigation";
import { Briefcase } from "lucide-react";
import { AppShell } from "@/components/AppShell";
import { getSession } from "@/lib/auth";
import { getBranchPicInfo } from "@/lib/pic-contact";

async function AcAmWorkspaceLoader() {
  const session = await getSession();
  if (!session) redirect("/");
  if (session.role === "TOKO") redirect("/toko");

  const branchInfo = await getBranchPicInfo(session.cabang);

  return (
    <AppShell session={session} branchInfo={branchInfo}>
      <div className="rounded-xl border-2 border-zinc-900 bg-white p-6 nb-shadow">
        <div className="flex items-start gap-3">
          <div className="flex h-12 w-12 shrink-0 items-center justify-center rounded-xl border-2 border-zinc-900 bg-[#FFD100] text-zinc-900">
            <Briefcase className="h-6 w-6" />
          </div>
          <div>
            <h1 className="text-xl font-extrabold text-zinc-900">
              {session.role} Terpilih: {session.supervisor_name}
            </h1>
            <p className="mt-1 text-base text-zinc-700">
              Cabang <strong>{session.cabang}</strong>
            </p>
            <p className="mt-3 rounded-lg border-2 border-zinc-900 bg-[#FFFDF5] p-3 text-sm font-medium text-zinc-800">
              Fase 2 (Pilih AC/AM Tanpa Login) sudah aktif. Pada{" "}
              <strong>Fase 3–4</strong>, halaman ini akan menampilkan rekap
              toko-toko yang Anda pegang beserta daftar shipment dan form dropdown
              alasan keterlambatan yang terhubung ke SistemSAPA.
            </p>
          </div>
        </div>
      </div>
    </AppShell>
  );
}

export default function AcAmPage() {
  return (
    <Suspense
      fallback={
        <div className="mx-auto max-w-4xl p-8 text-base font-bold text-zinc-700">
          Memuat data supervisi AC/AM...
        </div>
      }
    >
      <AcAmWorkspaceLoader />
    </Suspense>
  );
}
