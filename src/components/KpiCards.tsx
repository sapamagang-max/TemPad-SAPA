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
    <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
      <button
        type="button"
        onClick={() => onSelectFilter("BELUM")}
        className={`rounded-xl border-2 border-zinc-900 p-4 text-left transition-all nb-shadow-sm ${
          unrespondedCount > 0
            ? activeFilter === "BELUM"
              ? "bg-[#FFD100] ring-2 ring-zinc-900"
              : "bg-amber-50 hover:bg-amber-100"
            : "bg-white hover:bg-zinc-50"
        }`}
      >
        <p className="text-xs font-extrabold uppercase tracking-wide text-zinc-600">
          Perlu Diisi Toko
        </p>
        <p
          className={`mt-1 text-3xl font-black ${
            unrespondedCount > 0 ? "text-[#E31E24]" : "text-zinc-900"
          }`}
        >
          {unrespondedCount}
        </p>
        <p className="mt-0.5 text-xs font-semibold text-zinc-600">
          Klik untuk saring
        </p>
      </button>

      <div className="rounded-xl border-2 border-zinc-900 bg-white p-4 nb-shadow-sm">
        <p className="text-xs font-extrabold uppercase tracking-wide text-zinc-600">
          Tertunda &gt; 2 Jam
        </p>
        <p
          className={`mt-1 text-3xl font-black ${
            criticalCount > 0 ? "text-[#E31E24]" : "text-zinc-900"
          }`}
        >
          {criticalCount}
        </p>
        <p className="mt-0.5 text-xs font-semibold text-zinc-600">
          Prioritas segera dicek
        </p>
      </div>

      <button
        type="button"
        onClick={() => onSelectFilter("PROSES")}
        className={`rounded-xl border-2 border-zinc-900 p-4 text-left transition-all nb-shadow-sm ${
          activeFilter === "PROSES"
            ? "bg-emerald-100 ring-2 ring-zinc-900"
            : "bg-white hover:bg-emerald-50"
        }`}
      >
        <p className="text-xs font-extrabold uppercase tracking-wide text-zinc-600">
          Sudah Dilaporkan
        </p>
        <p className="mt-1 text-3xl font-black text-[#10B981]">
          {reportedCount}
        </p>
        <p className="mt-0.5 text-xs font-semibold text-zinc-600">
          Sudah masuk SistemSAPA
        </p>
      </button>

      <button
        type="button"
        onClick={() => onSelectFilter("ALL")}
        className={`rounded-xl border-2 border-zinc-900 p-4 text-left transition-all nb-shadow-sm ${
          activeFilter === "ALL"
            ? "bg-blue-100 ring-2 ring-zinc-900"
            : "bg-white hover:bg-blue-50"
        }`}
      >
        <p className="text-xs font-extrabold uppercase tracking-wide text-zinc-600">
          Total Order Aktif
        </p>
        <p className="mt-1 text-3xl font-black text-[#00529B]">{totalCount}</p>
        <p className="mt-0.5 text-xs font-semibold text-zinc-600">
          Klik untuk tampilkan semua
        </p>
      </button>
    </div>
  );
}
