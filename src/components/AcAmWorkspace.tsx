"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  Calendar,
  CheckCircle2,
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
import type { MonitoringTicket, SupervisorSession } from "@/types/database";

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
  const [showSampaiTujuan, setShowSampaiTujuan] = useState(false);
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
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [lastLoadedLabel, setLastLoadedLabel] = useState("");
  const [toastMsg, setToastMsg] = useState<string | null>(null);

  const lastFocusRefreshRef = useRef<number>(0);

  useEffect(() => {
    let active = true;
    fetch("/api/options")
      .then((res) => res.json())
      .then((data) => {
        if (active && data.ok && data.options) {
          setOptions({
            grouping: data.options.grouping ?? [],
            alasan_req_batal: data.options.alasan_req_batal ?? [],
          });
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
    setTickets(nextTickets);
    syncStoreAggregatesFromTickets(nextTickets);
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
    return {
      total: tickets.length,
      belum,
      reqBatal,
      kirim,
    };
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

  const resolvedCabang =
    session.cabang !== "-"
      ? session.cabang
      : tickets.find((t) => t.cabang?.trim())?.cabang?.trim() || "-";

  return (
    <div className="space-y-4">
      {/* Toast Sukses */}
      {toastMsg && (
        <div className="fixed bottom-5 right-5 z-50 flex items-center gap-2 rounded-xl border-2 border-zinc-900 bg-[#10B981] px-4 py-2.5 text-sm font-extrabold text-white nb-shadow">
          <CheckCircle2 className="h-5 w-5 shrink-0" />
          <span>{toastMsg}</span>
        </div>
      )}

      {/* Toolbar Ringkas Laptop ala Spreadsheet */}
      <section className="rounded-xl border-2 border-zinc-900 bg-white p-3.5 nb-shadow-sm">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="text-lg font-black text-zinc-900">
              Spreadsheet Pendingan {session.role}: {session.supervisor_name}
            </h1>
            <p className="text-xs text-zinc-600">
              Cabang <strong>{resolvedCabang}</strong> •{" "}
              <strong>{pendingStoreCount}</strong> dari{" "}
              <strong>{totalSupervisedStores} toko</strong> ada pendingan
              {lastLoadedLabel && ` • Dimuat ${lastLoadedLabel}`}
            </p>
          </div>

          {/* Switch Cepat Spreadsheet vs Rekap Toko WA */}
          <div className="flex flex-wrap items-center gap-2">
            <div className="inline-flex rounded-xl border-2 border-zinc-900 bg-[#FFFDF5] p-0.5">
              <button
                type="button"
                onClick={() => setActiveTab("SPREADSHEET")}
                className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-extrabold transition-all ${
                  activeTab === "SPREADSHEET"
                    ? "bg-[#00529B] text-white"
                    : "text-zinc-800 hover:bg-zinc-200"
                }`}
              >
                <Table2 className="h-4 w-4" />
                <span>Spreadsheet ({tickets.length})</span>
              </button>
              <button
                type="button"
                onClick={() => setActiveTab("STORES")}
                className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-extrabold transition-all ${
                  activeTab === "STORES"
                    ? "bg-[#FFD100] text-zinc-900"
                    : "text-zinc-800 hover:bg-zinc-200"
                }`}
              >
                <Store className="h-4 w-4" />
                <span>Per Toko &amp; WA ({pendingStoreCount})</span>
              </button>
            </div>

            <button
              type="button"
              onClick={() => loadSummary(tanggal, showSampaiTujuan)}
              disabled={loading}
              className="inline-flex items-center gap-1.5 rounded-xl border-2 border-zinc-900 bg-[#FFD100] px-3 py-1.5 text-xs font-extrabold text-zinc-900 hover:bg-yellow-300 disabled:opacity-60"
            >
              <RefreshCw
                className={`h-4 w-4 ${loading ? "animate-spin" : ""}`}
              />
              <span>Muat Ulang</span>
            </button>
          </div>
        </div>

        {/* Bar Filter 1 Baris Rapi */}
        <div className="mt-3 flex flex-wrap items-center justify-between gap-2.5 border-t border-zinc-200 pt-3">
          <div className="flex flex-wrap items-center gap-2">
            <label className="inline-flex items-center gap-1.5 rounded-lg border-2 border-zinc-900 bg-[#FFFDF5] px-2.5 py-1.5 text-xs font-extrabold text-zinc-900">
              <Calendar className="h-4 w-4 text-[#00529B]" />
              <input
                type="date"
                value={tanggal}
                onChange={(e) => handleDateChange(e.target.value)}
                className="bg-transparent font-extrabold text-zinc-900 focus:outline-none"
              />
            </label>

            <div className="relative w-64">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-zinc-500" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Cari Kode Toko / Shipment / Nama..."
                className="w-full rounded-lg border-2 border-zinc-900 bg-[#FFFDF5] py-1.5 pl-8 pr-2.5 text-xs font-bold text-zinc-900 placeholder:font-normal placeholder:text-zinc-400"
              />
            </div>

            {activeTab === "SPREADSHEET" && pendingStoreCount > 0 && (
              <select
                value={selectedStoreCode}
                onChange={(e) => setSelectedStoreCode(e.target.value)}
                aria-label="Filter Toko"
                className="rounded-lg border-2 border-zinc-900 bg-[#FFFDF5] px-2.5 py-1.5 text-xs font-bold text-zinc-900 focus:outline-none"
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
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {activeTab === "SPREADSHEET" && (
              <div className="flex flex-wrap items-center gap-1.5">
                {(
                  [
                    { id: "ALL", label: `Semua (${counts.total})` },
                    { id: "BELUM", label: `Belum Diisi (${counts.belum})` },
                    { id: "REQ_BATAL", label: `Req Batal (${counts.reqBatal})` },
                    { id: "KIRIM", label: `Kirim (${counts.kirim})` },
                  ] as const
                ).map((chip) => (
                  <button
                    key={chip.id}
                    type="button"
                    onClick={() => setQuickFilter(chip.id)}
                    className={`rounded-lg border border-zinc-900 px-2.5 py-1 text-xs font-extrabold transition-all ${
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

            <label className="inline-flex cursor-pointer items-center gap-1.5 text-xs font-bold text-zinc-700">
              <input
                type="checkbox"
                checked={showSampaiTujuan}
                onChange={(e) => handleToggleSampaiTujuan(e.target.checked)}
                className="h-4 w-4 accent-[#00529B]"
              />
              <span>
                Sampai Tujuan
                {hiddenSampaiTujuanCount > 0
                  ? ` (+${hiddenSampaiTujuanCount})`
                  : ""}
              </span>
            </label>
          </div>
        </div>
      </section>

      {/* Error Banner */}
      {errorMsg && (
        <div className="flex items-center gap-2 rounded-xl border-2 border-zinc-900 bg-red-50 p-3.5 text-sm font-bold text-[#E31E24]">
          <AlertCircle className="h-5 w-5 shrink-0" />
          <span>{errorMsg}</span>
        </div>
      )}

      {/* Konten Utama */}
      {loading ? (
        <div className="rounded-xl border-2 border-zinc-900 bg-white p-8 text-center text-base font-bold text-zinc-700 nb-shadow-sm">
          Memuat spreadsheet pendingan {session.supervisor_name}...
        </div>
      ) : tickets.length === 0 ? (
        <div className="rounded-xl border-2 border-zinc-900 bg-white p-8 text-center nb-shadow-sm">
          <p className="text-lg font-extrabold text-zinc-900">
            Belum ada pendingan di wilayah Anda untuk tanggal {tanggal}
          </p>
          <p className="mt-1 text-sm text-zinc-600">
            Pilih tanggal lain atau klik tombol di bawah untuk melihat tanggal data
            terakhir.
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
        <AcStoreSummaryList
          stores={filteredPendingStores}
          viewMode="TABLE"
          onOpenStoreOrders={(kodeToko) => {
            setSelectedStoreCode(kodeToko);
            setQuickFilter("ALL");
            setActiveTab("SPREADSHEET");
          }}
        />
      ) : filteredTickets.length === 0 ? (
        <div className="rounded-xl border-2 border-zinc-900 bg-white p-8 text-center nb-shadow-sm">
          <p className="text-base font-extrabold text-zinc-900">
            Tidak ada baris yang cocok dengan filter ini.
          </p>
        </div>
      ) : (
        <AcAmSpreadsheet
          tickets={filteredTickets}
          groupingOptions={options.grouping}
          reqBatalOptions={options.alasan_req_batal}
          onAddReqBatalOption={handleAddReqBatalOption}
          onSaveRow={handleSaveRow}
        />
      )}
    </div>
  );
}
