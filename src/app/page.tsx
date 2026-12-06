import { Suspense } from "react";
import { FileSpreadsheet } from "lucide-react";
import { RoleEntrySelector } from "@/components/RoleEntrySelector";

export default function HomePage() {
  return (
    <div className="flex min-h-screen flex-col bg-[#F3F4F6] text-slate-900">
      {/* Top Excel-style Ribbon Header */}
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
                Aplikasi Laporan Pendingan SAPA • Terhubung ke SistemSAPA HO
              </p>
            </div>
          </div>
          <span className="hidden rounded bg-white/15 px-2.5 py-1 font-mono text-xs text-emerald-50 sm:inline-block">
            SAPA_Laporan.xlsx
          </span>
        </div>
      </header>

      {/* Formula Bar (fx) */}
      <div className="border-b border-slate-300 bg-white">
        <div className="mx-auto flex w-full max-w-4xl items-center gap-2.5 px-4 py-1.5 text-xs text-slate-600">
          <span className="rounded border border-slate-300 bg-slate-100 px-2 py-0.5 font-mono font-bold italic text-slate-700">
            fx
          </span>
          <span className="truncate">
            Pilih sheet peran (Anak Toko atau AC/AM), ketik pencarian, lalu klik
            langsung baris yang sesuai.
          </span>
        </div>
      </div>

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

      <footer className="border-t border-slate-300 bg-[#E2E8F0] px-4 py-2 text-xs text-slate-600">
        <div className="mx-auto flex w-full max-w-4xl items-center justify-between">
          <span>Siap • Data diambil otomatis dari SistemSAPA Pusat</span>
          <span className="hidden sm:inline">Tanpa Login Rumit</span>
        </div>
      </footer>
    </div>
  );
}
