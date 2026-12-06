"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  ArrowLeft,
  Calendar,
  CheckCircle2,
  Layers,
  LayoutList,
  RefreshCw,
  Search,
  Store,
  Table2,
  ClipboardList,
} from "lucide-react";
import type { AcStoreSummaryItem } from "@/app/api/ac-am/summary/route";
import { AcStoreSummaryList } from "@/components/AcStoreSummaryList";
import { KpiCards, type KpiQuickFilter } from "@/components/KpiCards";
import {
  ReportDrawer,
  type DropdownOptionsMap,
  type ReportPayload,
} from "@/components/ReportDrawer";
import { SpreadsheetTable } from "@/components/SpreadsheetTable";
import { TicketCardList } from "@/components/TicketCardList";
import { getWibTimeTag } from "@/lib/date";
import type { MonitoringTicket, SupervisorSession } from "@/types/database";

const EMPTY_OPTIONS: DropdownOptionsMap = {
  status: [],
  kondisi_motor: [],
  grouping: [],
  status_konfirmasi: [],
};

interface AcAmWorkspaceProps {
  session: SupervisorSession;
  initialDate: string;
}

export function AcAmWorkspace({ session, initialDate }: AcAmWorkspaceProps) {
  const [tanggal, setTanggal] = useState(initialDate);
  const [showSampaiTujuan, setShowSampaiTujuan] = useState(false);
  const [activeTab, setActiveTab] = useState<"STORES" | "SHIPMENTS">("STORES");
  const [onlyPendingStores, setOnlyPendingStores] = useState(true);
  const [selectedStoreCode, setSelectedStoreCode] = useState<string>("");

  const [quickFilter, setQuickFilter] = useState<KpiQuickFilter>("ALL");
  const [searchQuery, setSearchQuery] = useState("");
  const [viewMode, setViewMode] = useState<"TABLE" | "CARD">("TABLE");

  const [stores, setStores] = useState<AcStoreSummaryItem[]>([]);
  const [tickets, setTickets] = useState<MonitoringTicket[]>([]);
  const [totalSupervisedStores, setTotalSupervisedStores] = useState(0);
  const [latestAvailableDate, setLatestAvailableDate] = useState<string | null>(
    null
  );
  const [hiddenSampaiTujuanCount, setHiddenSampaiTujuanCount] = useState(0);
  const [options, setOptions] = useState<DropdownOptionsMap>(EMPTY_OPTIONS);

  const [loading, setLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [lastLoadedLabel, setLastLoadedLabel] = useState("");
  const [toastMsg, setToastMsg] = useState<string | null>(null);

  const [selectedIds, setSelectedIds] = useState<number[]>([]);
  const [drawerTickets, setDrawerTickets] = useState<MonitoringTicket[] | null>(
    null
  );

  const lastFocusRefreshRef = useRef<number>(0);

  useEffect(() => {
    const id = setTimeout(() => {
      if (window.innerWidth < 768) {
        setViewMode("CARD");
      }
    }, 0);
    return () => clearTimeout(id);
  }, []);

  useEffect(() => {
    let active = true;
    fetch("/api/options")
      .then((res) => res.json())
      .then((data) => {
        if (active && data.ok && data.options) {
          setOptions(data.options);
        }
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);

  const fetchSummaryData = useCallback(
    async (targetDate: string, includeSampaiTujuan: boolean) => {
      const params = new URLSearchParams({
        tanggal: targetDate,
        showSampaiTujuan: includeSampaiTujuan ? "1" : "0",
      });
      const res = await fetch(`/api/ac-am/summary?${params.toString()}`);
      const data = await res.json();
      if (!res.ok || !data.ok) {
        throw new Error(data.error || "Gagal memuat data supervisi.");
      }
      return data as {
        stores?: AcStoreSummaryItem[];
        tickets?: MonitoringTicket[];
        totalSupervisedStores?: number;
        latestAvailableDate?: string | null;
        hiddenSampaiTujuanCount?: number;
      };
    },
    []
  );

  const loadSummary = useCallback(
    async (targetDate: string, includeSampaiTujuan: boolean) => {
      setLoading(true);
      setErrorMsg(null);
      try {
        const data = await fetchSummaryData(targetDate, includeSampaiTujuan);
        setStores(data.stores ?? []);
        setTickets(data.tickets ?? []);
        setTotalSupervisedStores(data.totalSupervisedStores ?? 0);
        setLatestAvailableDate(data.latestAvailableDate ?? null);
        setHiddenSampaiTujuanCount(data.hiddenSampaiTujuanCount ?? 0);
        setSelectedIds([]);
        setLastLoadedLabel(getWibTimeTag());
      } catch (err) {
        setErrorMsg(
          err instanceof Error ? err.message : "Gagal memuat data supervisi."
        );
      } finally {
        setLoading(false);
      }
    },
    [fetchSummaryData]
  );

  useEffect(() => {
    let active = true;
    fetchSummaryData(tanggal, showSampaiTujuan)
      .then((data) => {
        if (!active) return;
        setStores(data.stores ?? []);
        setTickets(data.tickets ?? []);
        setTotalSupervisedStores(data.totalSupervisedStores ?? 0);
        setLatestAvailableDate(data.latestAvailableDate ?? null);
        setHiddenSampaiTujuanCount(data.hiddenSampaiTujuanCount ?? 0);
        setSelectedIds([]);
        setErrorMsg(null);
        setLastLoadedLabel(getWibTimeTag());
      })
      .catch((err) => {
        if (!active) return;
        setErrorMsg(
          err instanceof Error ? err.message : "Gagal memuat data supervisi."
        );
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [tanggal, showSampaiTujuan, fetchSummaryData]);

  useEffect(() => {
    function handleFocus() {
      const now = Date.now();
      if (now - lastFocusRefreshRef.current > 60_000) {
        lastFocusRefreshRef.current = now;
        loadSummary(tanggal, showSampaiTujuan);
      }
    }
    window.addEventListener("focus", handleFocus);
    return () => window.removeEventListener("focus", handleFocus);
  }, [tanggal, showSampaiTujuan, loadSummary]);

  function handleDateChange(nextDate: string) {
    setLoading(true);
    setErrorMsg(null);
    setTanggal(nextDate);
  }

  function handleToggleSampaiTujuan(checked: boolean) {
    setLoading(true);
    setErrorMsg(null);
    setShowSampaiTujuan(checked);
  }

  function showToast(message: string) {
    setToastMsg(message);
    setTimeout(() => {
      setToastMsg((cur) => (cur === message ? null : cur));
    }, 3500);
  }

  function syncStoreAggregatesFromTickets(nextTickets: MonitoringTicket[]) {
    setStores((prevStores) =>
      prevStores.map((st) => {
        const storeTickets = nextTickets.filter(
          (t) => (t.kode_toko ?? "").toUpperCase() === st.kode_toko
        );
        let belum = 0;
        let proses = 0;
        let selesai = 0;
        for (const t of storeTickets) {
          const s = t.status.trim().toLowerCase();
          if ((s === "" || s === "belum") && !t.updated_by?.trim()) {
            belum += 1;
          } else if (s === "selesai" || s === "done" || s === "closed") {
            selesai += 1;
          } else {
            proses += 1;
          }
        }
        return {
          ...st,
          total_active: storeTickets.length,
          belum_diisi: belum,
          dalam_proses: proses,
          selesai,
        };
      })
    );
  }

  async function handleSaveSingle(
    ticket: MonitoringTicket,
    payload: ReportPayload
  ) {
    const res = await fetch(`/api/tickets/${ticket.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    if (!res.ok || !data.ok) {
      throw new Error(data.error || "Gagal menyimpan laporan.");
    }

    const updated: MonitoringTicket = data.ticket;
    const nextTickets = tickets.map((row) =>
      row.shipment === updated.shipment && row.tipe === updated.tipe
        ? {
            ...row,
            ...updated,
            first_jam: row.first_jam,
            last_jam: row.last_jam,
            jam_count: row.jam_count,
            jam_history: row.jam_history,
            previous_report_summary: null,
          }
        : row
    );
    setTickets(nextTickets);
    syncStoreAggregatesFromTickets(nextTickets);
    showToast(`Follow up ${updated.shipment} tersimpan ke SistemSAPA!`);
  }

  async function handleSaveBatch(
    targetTickets: MonitoringTicket[],
    payload: ReportPayload
  ) {
    const res = await fetch("/api/tickets/batch-update", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ticketIds: targetTickets.map((t) => t.id),
        report: payload,
      }),
    });
    const data = await res.json();
    if (!res.ok || !data.ok) {
      throw new Error(data.error || "Gagal menyimpan laporan massal.");
    }

    const updatedMap = new Map<string, MonitoringTicket>();
    for (const u of (data.tickets ?? []) as MonitoringTicket[]) {
      updatedMap.set(`${u.tipe}::${u.shipment}`, u);
    }

    const nextTickets = tickets.map((row) => {
      const u = updatedMap.get(`${row.tipe}::${row.shipment}`);
      if (!u) return row;
      return {
        ...row,
        ...u,
        first_jam: row.first_jam,
        last_jam: row.last_jam,
        jam_count: row.jam_count,
        jam_history: row.jam_history,
        previous_report_summary: null,
      };
    });
    setTickets(nextTickets);
    syncStoreAggregatesFromTickets(nextTickets);
    setSelectedIds([]);
    showToast(`${data.updatedCount} shipment berhasil diperbarui!`);
  }

  const stats = useMemo(() => {
    let unresponded = 0;
    let critical = 0;
    let reported = 0;

    for (const t of tickets) {
      const isBelum =
        (t.status.trim().toLowerCase() === "belum" || t.status.trim() === "") &&
        !t.updated_by?.trim();
      if (isBelum) unresponded += 1;
      else reported += 1;

      const sla = (t.sla ?? "").trim();
      if (sla.startsWith("7.") || sla.startsWith("6.") || sla.startsWith("5.")) {
        critical += 1;
      }
    }

    return { total: tickets.length, unresponded, critical, reported };
  }, [tickets]);

  const pendingStoreCount = useMemo(
    () => stores.filter((s) => s.total_active > 0).length,
    [stores]
  );

  const filteredStores = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return stores.filter((s) => {
      if (onlyPendingStores && s.total_active === 0) return false;
      if (q) {
        const hay = `${s.kode_toko} ${s.nama_toko}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [stores, onlyPendingStores, searchQuery]);

  const filteredTickets = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return tickets.filter((t) => {
      if (
        selectedStoreCode &&
        (t.kode_toko ?? "").toUpperCase() !== selectedStoreCode
      ) {
        return false;
      }

      const statusLower = t.status.trim().toLowerCase();
      const isBelum =
        (statusLower === "belum" || statusLower === "") &&
        !t.updated_by?.trim();
      const isSelesai =
        statusLower === "selesai" ||
        statusLower === "done" ||
        statusLower === "closed";

      if (quickFilter === "BELUM" && !isBelum) return false;
      if (quickFilter === "PROSES" && (isBelum || isSelesai)) return false;
      if (quickFilter === "SELESAI" && !isSelesai) return false;

      if (q) {
        const hay = `${t.kode_toko ?? ""} ${t.nama_toko ?? ""} ${t.shipment} ${t.nama_konsumen ?? ""} ${t.kendala ?? ""}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [tickets, selectedStoreCode, quickFilter, searchQuery]);

  const selectedStoreInfo = useMemo(
    () =>
      selectedStoreCode
        ? stores.find((s) => s.kode_toko === selectedStoreCode) ?? null
        : null,
    [stores, selectedStoreCode]
  );

  function toggleSelect(id: number) {
    setSelectedIds((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]
    );
  }

  function toggleSelectAll() {
    if (
      filteredTickets.length > 0 &&
      filteredTickets.every((t) => selectedIds.includes(t.id))
    ) {
      setSelectedIds([]);
    } else {
      setSelectedIds(filteredTickets.map((t) => t.id));
    }
  }

  function openStoreOrders(kodeToko: string) {
    setSelectedStoreCode(kodeToko);
    setSelectedIds([]);
    setQuickFilter("ALL");
    setActiveTab("SHIPMENTS");
  }

  const resolvedCabang =
    session.cabang !== "-"
      ? session.cabang
      : tickets.find((t) => t.cabang?.trim())?.cabang?.trim() || "-";

  return (
    <div className="space-y-5">
      {/* Toast Sukses */}
      {toastMsg && (
        <div className="fixed bottom-5 right-5 z-50 flex items-center gap-2 rounded-xl border-2 border-zinc-900 bg-[#10B981] px-4 py-3 text-sm font-extrabold text-white nb-shadow">
          <CheckCircle2 className="h-5 w-5 shrink-0" />
          <span>{toastMsg}</span>
        </div>
      )}

      {/* Header Supervisi */}
      <section className="rounded-xl border-2 border-zinc-900 bg-white p-4 nb-shadow-sm">
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <h1 className="text-lg font-black text-zinc-900 sm:text-xl">
              Supervisi {session.role}: {session.supervisor_name}
            </h1>
            <p className="text-sm text-zinc-600">
              Cabang <strong>{resolvedCabang}</strong> • Memegang{" "}
              <strong>{totalSupervisedStores} toko</strong> (
              <strong>{pendingStoreCount} toko</strong> ada pendingan pada{" "}
              {tanggal})
              {lastLoadedLabel && ` • Terakhir dimuat: ${lastLoadedLabel}`}
            </p>
          </div>
        </div>
      </section>

      {/* 4 Kartu Ringkas */}
      <KpiCards
        totalCount={stats.total}
        unrespondedCount={stats.unresponded}
        criticalCount={stats.critical}
        reportedCount={stats.reported}
        activeFilter={quickFilter}
        onSelectFilter={(filter) => {
          setQuickFilter(filter);
          setActiveTab("SHIPMENTS");
        }}
      />

      {/* Tab Utama + Toolbar */}
      <section className="space-y-3 rounded-xl border-2 border-zinc-900 bg-white p-4 nb-shadow-sm">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b-2 border-zinc-200 pb-3">
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              onClick={() => {
                setActiveTab("STORES");
                setSelectedStoreCode("");
                setSelectedIds([]);
              }}
              className={`inline-flex items-center gap-2 rounded-xl border-2 border-zinc-900 px-4 py-2 text-sm font-extrabold transition-all ${
                activeTab === "STORES"
                  ? "bg-[#FFD100] text-zinc-900 nb-shadow-sm"
                  : "bg-[#FFFDF5] text-zinc-800 hover:bg-zinc-100"
              }`}
            >
              <Store className="h-4 w-4" />
              <span>Toko yang Anda Pegang ({pendingStoreCount} Pending)</span>
            </button>

            <button
              type="button"
              onClick={() => setActiveTab("SHIPMENTS")}
              className={`inline-flex items-center gap-2 rounded-xl border-2 border-zinc-900 px-4 py-2 text-sm font-extrabold transition-all ${
                activeTab === "SHIPMENTS"
                  ? "bg-[#00529B] text-white nb-shadow-sm"
                  : "bg-[#FFFDF5] text-zinc-800 hover:bg-zinc-100"
              }`}
            >
              <ClipboardList className="h-4 w-4" />
              <span>Semua Shipment ({tickets.length})</span>
            </button>
          </div>

          {/* Switch Mode Tabel Excel vs Kartu */}
          <div className="flex flex-wrap items-center gap-2">
            <div className="inline-flex rounded-xl border-2 border-zinc-900 bg-[#FFFDF5] p-0.5">
              <button
                type="button"
                onClick={() => setViewMode("TABLE")}
                className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-extrabold transition-all ${
                  viewMode === "TABLE"
                    ? "bg-[#00529B] text-white"
                    : "text-zinc-800 hover:bg-zinc-200"
                }`}
              >
                <Table2 className="h-4 w-4" />
                <span>Tabel (Excel)</span>
              </button>
              <button
                type="button"
                onClick={() => setViewMode("CARD")}
                className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-extrabold transition-all ${
                  viewMode === "CARD"
                    ? "bg-[#00529B] text-white"
                    : "text-zinc-800 hover:bg-zinc-200"
                }`}
              >
                <LayoutList className="h-4 w-4" />
                <span>Kartu (HP)</span>
              </button>
            </div>

            <button
              type="button"
              onClick={() => loadSummary(tanggal, showSampaiTujuan)}
              disabled={loading}
              className="inline-flex items-center gap-1.5 rounded-xl border-2 border-zinc-900 bg-[#FFD100] px-3.5 py-2 text-xs font-extrabold text-zinc-900 hover:bg-yellow-300 disabled:opacity-60"
            >
              <RefreshCw
                className={`h-4 w-4 ${loading ? "animate-spin" : ""}`}
              />
              <span>Muat Ulang</span>
            </button>
          </div>
        </div>

        {/* Bar Pencarian & Tanggal */}
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2.5">
            <label className="inline-flex items-center gap-2 rounded-xl border-2 border-zinc-900 bg-[#FFFDF5] px-3 py-2 text-sm font-extrabold text-zinc-900">
              <Calendar className="h-4 w-4 text-[#00529B]" />
              <input
                type="date"
                value={tanggal}
                onChange={(e) => handleDateChange(e.target.value)}
                className="bg-transparent font-extrabold text-zinc-900 focus:outline-none"
              />
            </label>

            <div className="relative min-w-[230px] flex-1 sm:w-72">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-zinc-500" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder={
                  activeTab === "STORES"
                    ? "Cari Kode atau Nama Toko..."
                    : "Cari Toko / No. Shipment / Konsumen..."
                }
                className="w-full rounded-xl border-2 border-zinc-900 bg-[#FFFDF5] py-2 pl-9 pr-3 text-sm font-bold text-zinc-900 placeholder:font-normal placeholder:text-zinc-400"
              />
            </div>

            {activeTab === "SHIPMENTS" && stores.length > 0 && (
              <select
                value={selectedStoreCode}
                onChange={(e) => {
                  setSelectedStoreCode(e.target.value);
                  setSelectedIds([]);
                }}
                aria-label="Filter Toko"
                className="rounded-xl border-2 border-zinc-900 bg-[#FFFDF5] px-3 py-2 text-sm font-bold text-zinc-900 focus:outline-none focus:ring-2 focus:ring-[#00529B]"
              >
                <option value="">
                  Semua Toko ({pendingStoreCount} toko ada pending)
                </option>
                {stores
                  .filter((s) => s.total_active > 0)
                  .map((s) => (
                    <option key={s.kode_toko} value={s.kode_toko}>
                      [{s.kode_toko}] {s.nama_toko} ({s.total_active} order)
                    </option>
                  ))}
              </select>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-3">
            {activeTab === "STORES" && (
              <label className="inline-flex cursor-pointer items-center gap-2 text-xs font-bold text-zinc-700">
                <input
                  type="checkbox"
                  checked={onlyPendingStores}
                  onChange={(e) => setOnlyPendingStores(e.target.checked)}
                  className="h-4 w-4 accent-[#00529B]"
                />
                <span>Hanya toko yang ada pendingan</span>
              </label>
            )}

            <label className="inline-flex cursor-pointer items-center gap-2 text-xs font-bold text-zinc-700">
              <input
                type="checkbox"
                checked={showSampaiTujuan}
                onChange={(e) => handleToggleSampaiTujuan(e.target.checked)}
                className="h-4 w-4 accent-[#00529B]"
              />
              <span>
                Tampilkan &ldquo;Sampai Tujuan&rdquo;
                {hiddenSampaiTujuanCount > 0
                  ? ` (${hiddenSampaiTujuanCount})`
                  : ""}
              </span>
            </label>
          </div>
        </div>

        {/* Sub-filter Status ketika di Tab Shipments */}
        {activeTab === "SHIPMENTS" && (
          <div className="flex flex-wrap items-center gap-2 pt-1">
            {(
              [
                { id: "ALL", label: "Semua Aktif" },
                { id: "BELUM", label: "Belum Diisi" },
                { id: "PROSES", label: "Dalam Proses" },
                { id: "SELESAI", label: "Selesai" },
              ] as const
            ).map((chip) => (
              <button
                key={chip.id}
                type="button"
                onClick={() => setQuickFilter(chip.id)}
                className={`rounded-lg border-2 border-zinc-900 px-3 py-1 text-xs font-extrabold transition-all ${
                  quickFilter === chip.id
                    ? "bg-zinc-900 text-white"
                    : "bg-[#FFFDF5] text-zinc-800 hover:bg-zinc-100"
                }`}
              >
                {chip.label}
              </button>
            ))}
          </div>
        )}
      </section>

      {/* Banner ketika sedang membuka 1 toko tertentu */}
      {activeTab === "SHIPMENTS" && selectedStoreCode && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border-2 border-zinc-900 bg-[#FFD100] px-4 py-3 nb-shadow-sm">
          <div className="flex items-center gap-2 text-sm font-extrabold text-zinc-900">
            <Store className="h-5 w-5" />
            <span>
              Menampilkan Order Toko: [{selectedStoreCode}]{" "}
              {selectedStoreInfo?.nama_toko || ""}
            </span>
          </div>
          <button
            type="button"
            onClick={() => {
              setSelectedStoreCode("");
              setActiveTab("STORES");
            }}
            className="inline-flex items-center gap-1.5 rounded-lg border-2 border-zinc-900 bg-white px-3 py-1.5 text-xs font-extrabold text-zinc-900 hover:bg-zinc-100"
          >
            <ArrowLeft className="h-4 w-4" />
            <span>Kembali ke Daftar Toko</span>
          </button>
        </div>
      )}

      {/* Error Banner */}
      {errorMsg && (
        <div className="flex items-center gap-2 rounded-xl border-2 border-zinc-900 bg-red-50 p-4 text-sm font-bold text-[#E31E24]">
          <AlertCircle className="h-5 w-5 shrink-0" />
          <span>{errorMsg}</span>
        </div>
      )}

      {/* Batch Action Bar */}
      {activeTab === "SHIPMENTS" && selectedIds.length > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border-2 border-zinc-900 bg-[#00529B] px-4 py-3 text-white nb-shadow">
          <div className="flex items-center gap-2 text-sm font-extrabold">
            <Layers className="h-5 w-5 text-[#FFD100]" />
            <span>Terpilih {selectedIds.length} shipment</span>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setSelectedIds([])}
              className="rounded-lg border-2 border-zinc-900 bg-white px-3 py-1.5 text-xs font-extrabold text-zinc-900"
            >
              Batal Pilih
            </button>
            <button
              type="button"
              onClick={() =>
                setDrawerTickets(
                  tickets.filter((t) => selectedIds.includes(t.id))
                )
              }
              className="rounded-lg border-2 border-zinc-900 bg-[#FFD100] px-4 py-1.5 text-xs font-extrabold text-zinc-900 hover:bg-yellow-300"
            >
              Isi Alasan Sekaligus ({selectedIds.length})
            </button>
          </div>
        </div>
      )}

      {/* Konten Utama */}
      {loading ? (
        <div className="rounded-xl border-2 border-zinc-900 bg-white p-8 text-center text-base font-bold text-zinc-700 nb-shadow-sm">
          Memuat toko &amp; pendingan supervisi {session.supervisor_name}...
        </div>
      ) : tickets.length === 0 ? (
        <div className="rounded-xl border-2 border-zinc-900 bg-white p-8 text-center nb-shadow-sm">
          <p className="text-lg font-extrabold text-zinc-900">
            Belum ada pendingan di wilayah Anda untuk tanggal {tanggal}
          </p>
          <p className="mt-1 text-sm text-zinc-600">
            Coba pilih tanggal lain atau lihat tanggal data terakhir yang tersedia.
          </p>
          {latestAvailableDate && (
            <button
              type="button"
              onClick={() => handleDateChange(latestAvailableDate)}
              className="mt-4 inline-flex items-center gap-2 rounded-xl border-2 border-zinc-900 bg-[#FFD100] px-5 py-2.5 text-sm font-extrabold text-zinc-900 hover:bg-yellow-300 nb-shadow-sm"
            >
              <Calendar className="h-4 w-4" />
              <span>Lihat Data Terakhir ({latestAvailableDate})</span>
            </button>
          )}
        </div>
      ) : activeTab === "STORES" ? (
        filteredStores.length === 0 ? (
          <div className="rounded-xl border-2 border-zinc-900 bg-white p-8 text-center nb-shadow-sm">
            <p className="text-base font-extrabold text-zinc-900">
              Tidak ada toko yang cocok dengan pencarian/filter.
            </p>
          </div>
        ) : (
          <AcStoreSummaryList
            stores={filteredStores}
            viewMode={viewMode}
            onOpenStoreOrders={openStoreOrders}
          />
        )
      ) : filteredTickets.length === 0 ? (
        <div className="rounded-xl border-2 border-zinc-900 bg-white p-8 text-center nb-shadow-sm">
          <p className="text-base font-extrabold text-zinc-900">
            Tidak ada shipment yang cocok dengan filter ini.
          </p>
        </div>
      ) : viewMode === "TABLE" ? (
        <SpreadsheetTable
          tickets={filteredTickets}
          options={options}
          selectedIds={selectedIds}
          showStoreColumn={!selectedStoreCode}
          onToggleSelect={toggleSelect}
          onToggleSelectAll={toggleSelectAll}
          onSaveRow={handleSaveSingle}
          onOpenDetail={(ticket) => setDrawerTickets([ticket])}
        />
      ) : (
        <TicketCardList
          tickets={filteredTickets}
          selectedIds={selectedIds}
          showStoreInfo={!selectedStoreCode}
          onToggleSelect={toggleSelect}
          onOpenReport={(ticket) => setDrawerTickets([ticket])}
        />
      )}

      {/* Modal Form Laporan */}
      {drawerTickets && drawerTickets.length > 0 && (
        <ReportDrawer
          tickets={drawerTickets}
          options={options}
          defaultReporterName={`${session.role}: ${session.supervisor_name}`}
          onSaveReporterName={() => {}}
          onClose={() => setDrawerTickets(null)}
          onSubmit={async (payload) => {
            if (drawerTickets.length === 1) {
              await handleSaveSingle(drawerTickets[0], payload);
            } else {
              await handleSaveBatch(drawerTickets, payload);
            }
          }}
        />
      )}
    </div>
  );
}
