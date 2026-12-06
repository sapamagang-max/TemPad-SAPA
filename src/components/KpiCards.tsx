"use client";

export type KpiQuickFilter = "ALL" | "BELUM" | "PROSES" | "SELESAI";

interface KpiCardsProps {
  totalCount: number;
  unrespondedCount: number;
  criticalCount: number;
  reportedCount: number;
  activeFilter: KpiQuickFilter;
  onSelectFilter: (filter: KpiQuickFilter) => void;
}

export function KpiCards({
  totalCount,
  unrespondedCount,
  criticalCount,
  reportedCount,
  activeFilter,
  onSelectFilter,
}: KpiCardsProps) {
  return (
    <div className="grid grid-cols-2 overflow-hidden rounded-lg border border-slate-300 bg-white shadow-xs sm:grid-cols-4">
      <button
        type="button"
        onClick={() => onSelectFilter("BELUM")}
        className={`border-b border-r border-slate-200 px-3.5 py-2.5 text-left transition-colors sm:border-b-0 ${
          activeFilter === "BELUM"
            ? "bg-amber-50 ring-2 ring-inset ring-[#107C41]"
            : "hover:bg-slate-50"
        }`}
      >
        <p className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">
          Perlu Diisi
        </p>
        <p
          className={`mt-0.5 text-2xl font-bold tabular-nums ${
            unrespondedCount > 0 ? "text-red-600" : "text-slate-900"
          }`}
        >
          {unrespondedCount}
        </p>
      </button>

      <div className="border-b border-slate-200 px-3.5 py-2.5 text-left sm:border-b-0 sm:border-r">
        <p className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">
          Tertunda &gt; 2 Jam
        </p>
        <p
          className={`mt-0.5 text-2xl font-bold tabular-nums ${
            criticalCount > 0 ? "text-amber-600" : "text-slate-900"
          }`}
        >
          {criticalCount}
        </p>
      </div>

      <button
        type="button"
        onClick={() => onSelectFilter("PROSES")}
        className={`border-r border-slate-200 px-3.5 py-2.5 text-left transition-colors ${
          activeFilter === "PROSES"
            ? "bg-emerald-50 ring-2 ring-inset ring-[#107C41]"
            : "hover:bg-slate-50"
        }`}
      >
        <p className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">
          Sudah Dilaporkan
        </p>
        <p className="mt-0.5 text-2xl font-bold tabular-nums text-[#107C41]">
          {reportedCount}
        </p>
      </button>

      <button
        type="button"
        onClick={() => onSelectFilter("ALL")}
        className={`px-3.5 py-2.5 text-left transition-colors ${
          activeFilter === "ALL"
            ? "bg-blue-50 ring-2 ring-inset ring-[#1A73E8]"
            : "hover:bg-slate-50"
        }`}
      >
        <p className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">
          Total Aktif
        </p>
        <p className="mt-0.5 text-2xl font-bold tabular-nums text-[#1A73E8]">
          {totalCount}
        </p>
      </button>
    </div>
  );
}
