import { Suspense } from "react";
import { redirect } from "next/navigation";
import { Store } from "lucide-react";
import { AppShell } from "@/components/AppShell";
import { getSession } from "@/lib/auth";
import { getBranchPicInfo } from "@/lib/pic-contact";

async function TokoWorkspaceLoader() {
  const session = await getSession();
  if (!session) redirect("/");
  if (session.role !== "TOKO") redirect("/ac-am");

  const branchInfo = await getBranchPicInfo(session.cabang);

  return (
    <AppShell session={session} branchInfo={branchInfo}>
      <div className="rounded-xl border-2 border-zinc-900 bg-white p-6 nb-shadow">
        <div className="flex items-start gap-3">
          <div className="flex h-12 w-12 shrink-0 items-center justify-center rounded-xl border-2 border-zinc-900 bg-[#00529B] text-white">
            <Store className="h-6 w-6" />
          </div>
          <div>
            <h1 className="text-xl font-extrabold text-zinc-900">
              Toko Terpilih: [{session.kode_toko}] {session.nama_toko}
            </h1>
            <p className="mt-1 text-base text-zinc-700">
              Cabang <strong>{session.cabang}</strong>
              {session.nama_ac ? ` • AC: ${session.nama_ac}` : ""}
              {session.nama_am ? ` • AM: ${session.nama_am}` : ""}
            </p>
            <p className="mt-3 rounded-lg border-2 border-zinc-900 bg-[#FFFDF5] p-3 text-sm font-medium text-zinc-800">
              Fase 2 (Pilih Toko Tanpa Login) sudah aktif. Pada{" "}
              <strong>Fase 3</strong>, halaman ini akan menampilkan daftar
              shipment pendingan toko Anda (termasuk mode tabel seperti Excel &amp;
              pilihan alasan dropdown dari SistemSAPA).
            </p>
          </div>
        </div>
      </div>
    </AppShell>
  );
}

export default function TokoPage() {
  return (
    <Suspense
      fallback={
        <div className="mx-auto max-w-4xl p-8 text-base font-bold text-zinc-700">
          Memuat data toko...
        </div>
      }
    >
      <TokoWorkspaceLoader />
    </Suspense>
  );
}
