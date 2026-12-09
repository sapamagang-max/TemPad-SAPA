"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  Calendar,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  RefreshCw,
  Search,
  Store,
  Table2,
} from "lucide-react";
import type { AcStoreSummaryItem } from "@/app/api/ac-am/summary/route";
import {
  AcAmSpreadsheet,
  type AcSpreadsheetSavePayload,
} from "@/components/AcAmSpreadsheet";
import { AcStoreSummaryList } from "@/components/AcStoreSummaryList";
import type { DropdownOptionItem } from "@/components/ReportDrawer";
import { parseTicketToAcSpreadsheet } from "@/lib/ac-am-status";
import { getWibTimeTag } from "@/lib/date";
import { readDeviceCache, writeDeviceCache } from "@/lib/device-cache";
import { isTicketDone } from "@/lib/utils";
import type { MonitoringTicket, SupervisorSession } from "@/types/database";

const AC_OPTIONS_CACHE_KEY = "tempad_sapa_ac_options_v1";
const AC_OPTIONS_TTL_MS = 30 * 60 * 1000;
const AC_SUMMARY_TTL_MS = 5 * 60 * 1000;

interface AcSummaryCachePayload {
  stores?: AcStoreSummaryItem[];
  tickets?: MonitoringTicket[];
  totalSupervisedStores?: number;
  latestAvailableDate?: string | null;
  hiddenSampaiTujuanCount?: number;
}

function getAcSummaryCacheKey(
  session: SupervisorSession,
  targetDate: string,
  includeSampaiTujuan: boolean
): string {
  return `tempad:ac:${session.role}:${session.cabang}:${session.supervisor_name}:${targetDate}:${includeSampaiTujuan ? "all" : "nosampai"}`;
}

interface AcOptionsState {
  grouping: DropdownOptionItem[];
  alasan_req_batal: DropdownOptionItem[];
}

const EMPTY_AC_OPTIONS: AcOptionsState = {
  grouping: [],
  alasan_req_batal: [],
};

type QuickStatusFilter = "ALL" | "BELUM" | "REQ_BATAL" | "KIRIM";

interface AcAmWorkspaceProps {
  session: SupervisorSession;
  initialDate: string;
}

export function AcAmWorkspace({ session, initialDate }: AcAmWorkspaceProps) {
  const [tanggal, setTanggal] = useState(initialDate);
  const [showSampaiTujuan, setShowSampaiTujuan] = useState(true);
  const [showCompletedOrders, setShowCompletedOrders] = useState(false);
  const [showCompletedStores, setShowCompletedStores] = useState(false);
  const [activeTab, setActiveTab] = useState<"SPREADSHEET" | "STORES">(
    "SPREADSHEET"
  );
  const [selectedStoreCode, setSelectedStoreCode] = useState("");
  const [quickFilter, setQuickFilter] = useState<QuickStatusFilter>("ALL");
  const [searchQuery, setSearchQuery] = useState("");

  const [stores, setStores] = useState<AcStoreSummaryItem[]>([]);
  const [tickets, setTickets] = useState<MonitoringTicket[]>([]);
  const [totalSupervisedStores, setTotalSupervisedStores] = useState(0);
  const [latestAvailableDate, setLatestAvailableDate] = useState<string | null>(
    null
  );
  const [hiddenSampaiTujuanCount, setHiddenSampaiTujuanCount] = useState(0);
  const [options, setOptions] = useState<AcOptionsState>(EMPTY_AC_OPTIONS);

  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [lastLoadedLabel, setLastLoadedLabel] = useState("");
  const [toastMsg, setToastMsg] = useState<string | null>(null);

  const lastFocusRefreshRef = useRef<number>(0);

  useEffect(() => {
    let active = true;
    Promise.resolve().then(() => {
      if (!active) return;
      const cached = readDeviceCache<AcOptionsState>(
        AC_OPTIONS_CACHE_KEY,
        AC_OPTIONS_TTL_MS
      );
      if (cached) setOptions(cached);
    });
    fetch("/api/options")
      .then((res) => res.json())
      .then((data) => {
        if (active && data.ok && data.options) {
          const nextOpts = {
            grouping: data.options.grouping ?? [],
            alasan_req_batal: data.options.alasan_req_batal ?? [],
          };
          setOptions(nextOpts);
          writeDeviceCache(AC_OPTIONS_CACHE_KEY, nextOpts);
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
      const hasData = stores.length > 0 || tickets.length > 0;
      if (hasData) setRefreshing(true);
      else setLoading(true);
      setErrorMsg(null);
      try {
        const data = await fetchSummaryData(targetDate, includeSampaiTujuan);
        setStores(data.stores ?? []);
        setTickets(data.tickets ?? []);
        setTotalSupervisedStores(data.totalSupervisedStores ?? 0);
        setLatestAvailableDate(data.latestAvailableDate ?? null);
        setHiddenSampaiTujuanCount(data.hiddenSampaiTujuanCount ?? 0);
        setLastLoadedLabel(getWibTimeTag());
        writeDeviceCache<AcSummaryCachePayload>(
          getAcSummaryCacheKey(session, targetDate, includeSampaiTujuan),
          {
            stores: data.stores ?? [],
            tickets: data.tickets ?? [],
            totalSupervisedStores: data.totalSupervisedStores ?? 0,
            latestAvailableDate: data.latestAvailableDate ?? null,
            hiddenSampaiTujuanCount: data.hiddenSampaiTujuanCount ?? 0,
          }
        );
      } catch (err) {
        setErrorMsg(
          err instanceof Error ? err.message : "Gagal memuat data supervisi."
        );
      } finally {
        setLoading(false);
        setRefreshing(false);
      }
    },
    [fetchSummaryData, session, stores.length, tickets.length]
  );

  useEffect(() => {
    let active = true;
    const cacheKey = getAcSummaryCacheKey(session, tanggal, showSampaiTujuan);
    let hasCached = false;

    Promise.resolve().then(() => {
      if (!active) return;
      const cached = readDeviceCache<AcSummaryCachePayload>(
        cacheKey,
        AC_SUMMARY_TTL_MS
      );
      if (cached) {
        hasCached = true;
        setStores(cached.stores ?? []);
        setTickets(cached.tickets ?? []);
        setTotalSupervisedStores(cached.totalSupervisedStores ?? 0);
        setLatestAvailableDate(cached.latestAvailableDate ?? null);
        setHiddenSampaiTujuanCount(cached.hiddenSampaiTujuanCount ?? 0);
        setErrorMsg(null);
        setLoading(false);
        setRefreshing(true);
      }
    });

    fetchSummaryData(tanggal, showSampaiTujuan)
      .then((data) => {
        if (!active) return;
        setStores(data.stores ?? []);
        setTickets(data.tickets ?? []);
        setTotalSupervisedStores(data.totalSupervisedStores ?? 0);
        setLatestAvailableDate(data.latestAvailableDate ?? null);
        setHiddenSampaiTujuanCount(data.hiddenSampaiTujuanCount ?? 0);
        setErrorMsg(null);
        setLastLoadedLabel(getWibTimeTag());
        writeDeviceCache<AcSummaryCachePayload>(cacheKey, {
          stores: data.stores ?? [],
          tickets: data.tickets ?? [],
          totalSupervisedStores: data.totalSupervisedStores ?? 0,
          latestAvailableDate: data.latestAvailableDate ?? null,
          hiddenSampaiTujuanCount: data.hiddenSampaiTujuanCount ?? 0,
        });
      })
      .catch((err) => {
        if (!active) return;
        if (!hasCached) {
          setErrorMsg(
            err instanceof Error ? err.message : "Gagal memuat data supervisi."
          );
        }
      })
      .finally(() => {
        if (active) {
          setLoading(false);
          setRefreshing(false);
        }
      });
    return () => {
      active = false;
    };
  }, [tanggal, showSampaiTujuan, session, fetchSummaryData]);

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
    }, 3000);
  }

  async function handleAddReqBatalOption(
    label: string
  ): Promise<DropdownOptionItem> {
    const res = await fetch("/api/options/req-batal", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ label }),
    });
    const data = await res.json();
    if (!res.ok || !data.ok) {
      throw new Error(data.error || "Gagal menambah alasan baru.");
    }
    const created: DropdownOptionItem = data.option;
    setOptions((prev) => {
      const exists = prev.alasan_req_batal.some(
        (o) => o.label.toLowerCase() === created.label.toLowerCase()
      );
      if (exists) return prev;
      return {
        ...prev,
        alasan_req_batal: [...prev.alasan_req_batal, created],
      };
    });
    showToast(`Pilihan "${created.label}" ditambahkan!`);
    return created;
  }

  function computeUpdatedStoreAggregates(
    prevStores: AcStoreSummaryItem[],
    nextTickets: MonitoringTicket[]
  ): AcStoreSummaryItem[] {
    return prevStores.map((st) => {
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
    });
  }

  async function handleSaveRow(
    ticket: MonitoringTicket,
    payload: AcSpreadsheetSavePayload
  ) {
    const res = await fetch(`/api/tickets/${ticket.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        status: payload.status,
        grouping: payload.grouping,
        kendala: payload.kendala,
      }),
    });
    const data = await res.json();
    if (!res.ok || !data.ok) {
      throw new Error(data.error || "Gagal menyimpan baris spreadsheet.");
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
    const nextStores = computeUpdatedStoreAggregates(stores, nextTickets);
    setTickets(nextTickets);
    setStores(nextStores);
    writeDeviceCache<AcSummaryCachePayload>(
      getAcSummaryCacheKey(session, tanggal, showSampaiTujuan),
      {
        stores: nextStores,
        tickets: nextTickets,
        totalSupervisedStores,
        latestAvailableDate,
        hiddenSampaiTujuanCount,
      }
    );
    showToast(`${updated.shipment} tersimpan ke SistemSAPA!`);
  }

  const counts = useMemo(() => {
    let belum = 0;
    let reqBatal = 0;
    let kirim = 0;
    for (const t of tickets) {
      const parsed = parseTicketToAcSpreadsheet(t);
      if (!parsed.statusPesanan) belum += 1;
      else if (parsed.statusPesanan === "REQ BATAL") reqBatal += 1;
      else if (
        parsed.statusPesanan === "AKAN DIKIRIM" ||
        parsed.statusPesanan === "SELESAI KIRIM"
      ) {
        kirim += 1;
      }
    }
    return { total: tickets.length, belum, reqBatal, kirim };
  }, [tickets]);

  const pendingStoreCount = useMemo(
    () => stores.filter((s) => s.total_active > 0).length,
    [stores]
  );

  const filteredTickets = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return tickets.filter((t) => {
      if (
        selectedStoreCode &&
        (t.kode_toko ?? "").toUpperCase() !== selectedStoreCode
      ) {
        return false;
      }

      const parsed = parseTicketToAcSpreadsheet(t);
      if (quickFilter === "BELUM" && parsed.statusPesanan !== "") return false;
      if (quickFilter === "REQ_BATAL" && parsed.statusPesanan !== "REQ BATAL") {
        return false;
      }
      if (
        quickFilter === "KIRIM" &&
        parsed.statusPesanan !== "AKAN DIKIRIM" &&
        parsed.statusPesanan !== "SELESAI KIRIM"
      ) {
        return false;
      }

      if (q) {
        const hay = `${t.kode_toko ?? ""} ${t.nama_toko ?? ""} ${t.shipment} ${t.nama_konsumen ?? ""} ${t.kendala ?? ""}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [tickets, selectedStoreCode, quickFilter, searchQuery]);

  const filteredPendingStores = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return stores.filter((s) => {
      if (s.total_active === 0) return false;
      if (q) {
        const hay = `${s.kode_toko} ${s.nama_toko}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [stores, searchQuery]);

  const activeFilteredTickets = useMemo(
    () => filteredTickets.filter((t) => !isTicketDone(t.status)),
    [filteredTickets]
  );

  const completedFilteredTickets = useMemo(
    () => filteredTickets.filter((t) => isTicketDone(t.status)),
    [filteredTickets]
  );

  const activePendingStores = useMemo(
    () =>
      filteredPendingStores.filter(
        (s) => !(s.belum_diisi === 0 && s.dalam_proses === 0 && s.total_active > 0)
      ),
    [filteredPendingStores]
  );

  const completedPendingStores = useMemo(
    () =>
      filteredPendingStores.filter(
        (s) => s.belum_diisi === 0 && s.dalam_proses === 0 && s.total_active > 0
      ),
    [filteredPendingStores]
  );

  const resolvedCabang =
    session.cabang !== "-"
      ? session.cabang
      : tickets.find((t) => t.cabang?.trim())?.cabang?.trim() || "-";

  return (
    <div className="space-y-3">
      {toastMsg && (
        <div className="fixed bottom-5 right-5 z-50 flex items-center gap-2 rounded-lg bg-[#107C41] px-4 py-2.5 text-sm font-bold text-white shadow-lg">
          <CheckCircle2 className="h-4 w-4 shrink-0" />
          <span>{toastMsg}</span>
        </div>
      )}

      {/* Workbook Frame */}
      <div className="overflow-hidden rounded-lg border border-slate-300 bg-white shadow-xs">
        {/* Ribbon Toolbar Excel / Sheets */}
        <div className="border-b border-slate-300 bg-[#F8FAFC] px-3.5 py-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2.5">
            <div className="flex flex-wrap items-center gap-2">
              <label className="inline-flex items-center gap-1.5 rounded border border-slate-300 bg-white px-2.5 py-1 text-xs font-semibold text-slate-800">
                <Calendar className="h-3.5 w-3.5 text-[#107C41]" />
                <input
                  type="date"
                  value={tanggal}
                  onChange={(e) => handleDateChange(e.target.value)}
                  className="bg-transparent font-semibold text-slate-900 focus:outline-none"
                />
              </label>

              <div className="relative w-60">
                <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" />
                <input
                  type="text"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Cari Toko / Shipment / Konsumen..."
                  className="w-full rounded border border-slate-300 bg-white py-1 pl-8 pr-2.5 text-xs font-medium text-slate-900 placeholder:text-slate-400 focus:border-[#1A73E8] focus:outline-none"
                />
              </div>

              {activeTab === "SPREADSHEET" && pendingStoreCount > 0 && (
                <select
                  value={selectedStoreCode}
                  onChange={(e) => setSelectedStoreCode(e.target.value)}
                  aria-label="Filter Toko"
                  className="rounded border border-slate-300 bg-white px-2.5 py-1 text-xs font-semibold text-slate-800 focus:border-[#1A73E8] focus:outline-none"
                >
                  <option value="">
                    Semua Toko ({pendingStoreCount} toko)
                  </option>
                  {stores
                    .filter((s) => s.total_active > 0)
                    .map((s) => (
                      <option key={s.kode_toko} value={s.kode_toko}>
                        [{s.kode_toko}] {s.nama_toko} ({s.total_active})
                      </option>
                    ))}
                </select>
              )}

              {activeTab === "SPREADSHEET" && (
                <div className="flex flex-wrap items-center gap-1">
                  {(
                    [
                      { id: "ALL", label: `Semua (${counts.total})` },
                      { id: "BELUM", label: `Belum (${counts.belum})` },
                      { id: "REQ_BATAL", label: `Req Batal (${counts.reqBatal})` },
                      { id: "KIRIM", label: `Kirim (${counts.kirim})` },
                    ] as const
                  ).map((chip) => (
                    <button
                      key={chip.id}
                      type="button"
                      onClick={() => setQuickFilter(chip.id)}
                      className={`rounded border px-2 py-1 text-xs font-semibold transition-colors ${
                        quickFilter === chip.id
                          ? "border-[#107C41] bg-[#107C41] text-white"
                          : "border-slate-300 bg-white text-slate-700 hover:bg-slate-100"
                      }`}
                    >
                      {chip.label}
                    </button>
                  ))}
                </div>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-2.5">
              <label className="inline-flex cursor-pointer items-center gap-1.5 text-xs font-medium text-slate-600">
                <input
                  type="checkbox"
                  checked={showSampaiTujuan}
                  onChange={(e) => handleToggleSampaiTujuan(e.target.checked)}
                  className="h-3.5 w-3.5 accent-[#107C41]"
                />
                <span>
                  Sampai Tujuan
                  {hiddenSampaiTujuanCount > 0
                    ? ` (+${hiddenSampaiTujuanCount})`
                    : ""}
                </span>
              </label>

              <button
                type="button"
                onClick={() => loadSummary(tanggal, showSampaiTujuan)}
                disabled={loading || refreshing}
                className="inline-flex items-center gap-1.5 rounded border border-slate-300 bg-white px-2.5 py-1 text-xs font-bold text-slate-800 hover:bg-slate-100 disabled:opacity-60"
              >
                <RefreshCw
                  className={`h-3.5 w-3.5 text-[#107C41] ${loading || refreshing ? "animate-spin" : ""}`}
                />
                <span>Muat Ulang</span>
              </button>
            </div>
          </div>

          <p className="mt-1.5 text-[11px] text-slate-500">
            Cabang <strong>{resolvedCabang}</strong> • Memegang{" "}
            <strong>{totalSupervisedStores} toko</strong> ({pendingStoreCount}{" "}
            toko ada pendingan)
            {lastLoadedLabel && ` • Terakhir dimuat ${lastLoadedLabel}`}
          </p>
        </div>

        {errorMsg && (
          <div className="flex items-center gap-2 border-b border-red-200 bg-red-50 px-4 py-2.5 text-xs font-bold text-red-700">
            <AlertCircle className="h-4 w-4 shrink-0" />
            <span>{errorMsg}</span>
          </div>
        )}

        {/* Area Sheet Utama */}
        {loading ? (
          <div className="p-10 text-center text-sm font-semibold text-slate-600">
            Memuat spreadsheet pendingan {session.supervisor_name}...
          </div>
        ) : tickets.length === 0 ? (
          <div className="p-10 text-center">
            <p className="text-base font-bold text-slate-900">
              Belum ada pendingan di wilayah Anda untuk tanggal {tanggal}
            </p>
            <p className="mt-1 text-xs text-slate-500">
              Pilih tanggal lain atau klik tombol di bawah untuk melihat tanggal
              data terakhir.
            </p>
            {latestAvailableDate && (
              <button
                type="button"
                onClick={() => handleDateChange(latestAvailableDate)}
                className="mt-4 inline-flex items-center gap-2 rounded-lg bg-[#107C41] px-4 py-2 text-xs font-bold text-white hover:bg-[#0B5A30]"
              >
                <Calendar className="h-4 w-4" />
                <span>Lihat Data Terakhir ({latestAvailableDate})</span>
              </button>
            )}
          </div>
        ) : activeTab === "STORES" ? (
          <div>
            {activePendingStores.length > 0 ? (
              <AcStoreSummaryList
                stores={activePendingStores}
                viewMode="TABLE"
                onOpenStoreOrders={(kodeToko) => {
                  setSelectedStoreCode(kodeToko);
                  setQuickFilter("ALL");
                  setActiveTab("SPREADSHEET");
                }}
              />
            ) : (
              <div className="p-8 text-center text-sm font-semibold text-emerald-800 bg-emerald-50/40 border-b border-slate-200">
                Semua toko pada filter ini sudah selesai ditindaklanjuti.
              </div>
            )}

            {completedPendingStores.length > 0 && (
              <div className="border-t border-slate-200 bg-emerald-50/40">
                <button
                  type="button"
                  onClick={() => setShowCompletedStores((v) => !v)}
                  className="flex w-full items-center justify-between gap-2 px-4 py-2.5 text-left text-xs font-bold text-emerald-900 hover:bg-emerald-50/80"
                >
                  <span className="inline-flex items-center gap-1.5">
                    {showCompletedStores ? (
                      <ChevronDown className="h-4 w-4" />
                    ) : (
                      <ChevronRight className="h-4 w-4" />
                    )}
                    Toko Sudah Selesai Semua ({completedPendingStores.length}{" "}
                    toko)
                  </span>
                  <span className="text-[11px] font-semibold text-emerald-700">
                    {showCompletedStores ? "Minimize" : "Klik untuk lihat"}
                  </span>
                </button>
                {showCompletedStores && (
                  <AcStoreSummaryList
                    stores={completedPendingStores}
                    viewMode="TABLE"
                    onOpenStoreOrders={(kodeToko) => {
                      setSelectedStoreCode(kodeToko);
                      setQuickFilter("ALL");
                      setActiveTab("SPREADSHEET");
                    }}
                  />
                )}
              </div>
            )}
          </div>
        ) : filteredTickets.length === 0 ? (
          <div className="p-10 text-center text-sm font-semibold text-slate-600">
            Tidak ada baris yang cocok dengan filter ini.
          </div>
        ) : (
          <div>
            {activeFilteredTickets.length > 0 ? (
              <AcAmSpreadsheet
                tickets={activeFilteredTickets}
                groupingOptions={options.grouping}
                reqBatalOptions={options.alasan_req_batal}
                onAddReqBatalOption={handleAddReqBatalOption}
                onSaveRow={handleSaveRow}
              />
            ) : (
              <div className="border-b border-slate-200 bg-emerald-50/40 p-8 text-center text-sm font-semibold text-emerald-800">
                Semua pesanan pada filter ini sudah diselesaikan.
              </div>
            )}

            {completedFilteredTickets.length > 0 && (
              <div className="border-t border-slate-200 bg-emerald-50/40">
                <button
                  type="button"
                  onClick={() => setShowCompletedOrders((v) => !v)}
                  className="flex w-full items-center justify-between gap-2 px-4 py-2.5 text-left text-xs font-bold text-emerald-900 hover:bg-emerald-50/80"
                >
                  <span className="inline-flex items-center gap-1.5">
                    {showCompletedOrders ? (
                      <ChevronDown className="h-4 w-4" />
                    ) : (
                      <ChevronRight className="h-4 w-4" />
                    )}
                    Pesanan Sudah Diselesaikan (
                    {completedFilteredTickets.length} Order)
                  </span>
                  <span className="text-[11px] font-semibold text-emerald-700">
                    {showCompletedOrders ? "Minimize" : "Klik untuk lihat"}
                  </span>
                </button>
                {showCompletedOrders && (
                  <AcAmSpreadsheet
                    tickets={completedFilteredTickets}
                    groupingOptions={options.grouping}
                    reqBatalOptions={options.alasan_req_batal}
                    onAddReqBatalOption={handleAddReqBatalOption}
                    onSaveRow={handleSaveRow}
                  />
                )}
              </div>
            )}
          </div>
        )}

        {/* Bottom Excel Sheet Tabs Bar */}
        <div className="flex flex-wrap items-center gap-1 border-t border-slate-300 bg-[#F1F5F9] px-3 pt-1.5">
          <button
            type="button"
            onClick={() => setActiveTab("SPREADSHEET")}
            className={`inline-flex items-center gap-1.5 rounded-t-md border-x border-t px-3.5 py-1.5 text-xs font-bold transition-colors ${
              activeTab === "SPREADSHEET"
                ? "border-slate-300 border-b-2 border-b-[#107C41] bg-white text-[#107C41]"
                : "border-transparent text-slate-600 hover:bg-slate-200/70"
            }`}
          >
            <Table2 className="h-3.5 w-3.5" />
            <span>Sheet1: Pendingan ({tickets.length})</span>
          </button>

          <button
            type="button"
            onClick={() => setActiveTab("STORES")}
            className={`inline-flex items-center gap-1.5 rounded-t-md border-x border-t px-3.5 py-1.5 text-xs font-bold transition-colors ${
              activeTab === "STORES"
                ? "border-slate-300 border-b-2 border-b-[#107C41] bg-white text-[#107C41]"
                : "border-transparent text-slate-600 hover:bg-slate-200/70"
            }`}
          >
            <Store className="h-3.5 w-3.5" />
            <span>Sheet2: Rekap Toko &amp; WA ({pendingStoreCount})</span>
          </button>
        </div>
      </div>
    </div>
  );
}
