import { Suspense } from "react";
import Link from "next/link";
import { Building2, Layers } from "lucide-react";
import { RoleEntrySelector } from "@/components/RoleEntrySelector";

export default function HomePage() {
  return (
    <div className="relative flex min-h-dvh flex-col bg-gradient-to-b from-slate-50 via-[#F8FAFC] to-blue-50/50 text-slate-900">
      {/* Subtle Top Brand Accent */}
      <div className="h-1 w-full bg-gradient-to-r from-[#00529B] via-[#107C41] to-[#FFD100]" />

      <header className="sticky top-0 z-20 border-b border-slate-200/70 bg-white/85 backdrop-blur-md">
        <div className="flex w-full items-center justify-between gap-3 px-4 py-3 sm:px-6 lg:px-8">
          <div className="flex min-w-0 items-center gap-2.5">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-gradient-to-br from-[#00529B] to-[#0B63B8] text-white shadow-sm shadow-blue-900/15">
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
              className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-blue-200 bg-blue-50 px-2.5 py-1 text-[11px] font-extrabold text-[#00529B] transition hover:bg-blue-100"
            >
              <Building2 className="h-3 w-3" />
              <span>Nasional (@sat.co.id)</span>
            </Link>
            <span className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-emerald-200/80 bg-emerald-50/90 px-2.5 py-1 text-[11px] font-bold text-emerald-700">
              <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />
              Live HO
            </span>
          </div>
        </div>
      </header>

      <main className="flex w-full flex-1 flex-col px-4 pt-4 pb-16 sm:px-6 lg:px-8 sm:pt-6">
        <Suspense
          fallback={
            <div className="rounded-2xl border border-slate-200/80 bg-white p-6 text-center text-sm font-semibold text-slate-500 shadow-xs">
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
