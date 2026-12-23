import { Suspense } from "react";
import Link from "next/link";
import { Building2, Layers } from "lucide-react";
import { RoleEntrySelector } from "@/components/RoleEntrySelector";

export default function HomePage() {
  return (
    <div className="relative flex min-h-dvh flex-col bg-[#F8FAFC] text-slate-900">
      <header className="sticky top-0 z-20 border-b border-slate-200 bg-white">
        <div className="flex w-full items-center justify-between gap-3 px-4 py-3 sm:px-6 lg:px-8">
          <div className="flex min-w-0 items-center gap-2.5">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-[#00529B] text-white">
              <Layers className="h-4.5 w-4.5" aria-hidden="true" />
            </div>
            <div className="min-w-0">
              <h1 className="text-sm font-extrabold tracking-tight text-slate-900 sm:text-base">
                TemPad-SAPA
              </h1>
              <p className="text-[11px] font-medium text-slate-500">
                Portal Laporan Lapangan
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <Link
              href="/nasional/"
              className="inline-flex min-h-[38px] shrink-0 items-center gap-1.5 rounded-lg border border-blue-200 bg-blue-50 px-3 py-1.5 text-xs font-extrabold text-[#00529B] transition hover:bg-blue-100"
            >
              <Building2 className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Pantauan Nasional</span>
            </Link>
            <span className="hidden shrink-0 items-center gap-1.5 rounded-lg border border-emerald-200 bg-emerald-50 px-2.5 py-1.5 text-[11px] font-bold text-emerald-800 sm:inline-flex">
              <span className="h-2 w-2 rounded-full bg-[#107C41]" />
              Live HO
            </span>
          </div>
        </div>
      </header>

      <main className="flex w-full flex-1 flex-col px-4 pt-4 pb-16 sm:px-6 sm:pt-6 lg:px-8">
        <Suspense
          fallback={
            <div className="rounded-xl border border-slate-200 bg-white p-6 text-center text-sm font-semibold text-slate-500">
              Menyiapkan portal...
            </div>
          }
        >
          <RoleEntrySelector />
        </Suspense>
      </main>
    </div>
  );
}
