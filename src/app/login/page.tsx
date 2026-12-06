import { Suspense } from "react";
import { FileSpreadsheet } from "lucide-react";
import { RoleEntrySelector } from "@/components/RoleEntrySelector";

export default function LoginPage() {
  return (
    <div className="flex min-h-screen flex-col bg-[#F3F4F6] text-slate-900">
      <header className="border-b border-[#0B5A30] bg-[#107C41] text-white">
        <div className="mx-auto flex w-full max-w-4xl items-center justify-between gap-3 px-4 py-3">
          <div className="flex items-center gap-3">
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-white/15 ring-1 ring-white/25">
              <FileSpreadsheet className="h-6 w-6 text-white" />
            </div>
            <div>
              <h1 className="text-lg font-bold tracking-tight sm:text-xl">
                TemPad-SAPA
              </h1>
              <p className="text-xs text-emerald-100">
                Pilih Toko atau Nama AC/AM untuk Membuka Sheet Laporan
              </p>
            </div>
          </div>
        </div>
      </header>

      <main className="mx-auto w-full max-w-4xl flex-1 px-4 py-6">
        <Suspense
          fallback={
            <div className="rounded-lg border border-slate-300 bg-white p-6 text-sm font-semibold text-slate-600">
              Menyiapkan workbook...
            </div>
          }
        >
          <RoleEntrySelector />
        </Suspense>
      </main>
    </div>
  );
}
