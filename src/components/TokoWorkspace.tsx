"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  RefreshCw,
  Search,
  Table2,
  LayoutList,
  Calendar,
  CheckCircle2,
  UserCheck,
  AlertCircle,
  Layers,
} from "lucide-react";
import { KpiCards, type KpiQuickFilter } from "@/components/KpiCards";
import {
  ReportDrawer,
  type DropdownOptionsMap,
  type ReportPayload,
} from "@/components/ReportDrawer";
import { SpreadsheetTable } from "@/components/SpreadsheetTable";
import { TicketCardList } from "@/components/TicketCardList";
import { getWibTimeTag } from "@/lib/date";
import type { MonitoringTicket, TokoSession } from "@/types/database";

const REPORTER_STORAGE_KEY = "tempad_sapa_reporter_name";

const EMPTY_OPTIONS: DropdownOptionsMap = {
  status: [],
  kondisi_motor: [],
  grouping: [],
  status_konfirmasi: [],
};

interface TokoWorkspaceProps {
  session: TokoSession;
  initialDate: string;
}

export function TokoWorkspace({ session, initialDate }: TokoWorkspaceProps) {
  const [tanggal, setTanggal] = useState(initialDate);
  const [showSampaiTujuan, setShowSampaiTujuan] = useState(false);
  const [quickFilter, setQuickFilter] = useState<KpiQuickFilter>("ALL");
  const [searchQuery, setSearchQuery] = useState("");
  const [viewMode, setViewMode] = useState<"TABLE" | "CARD">("TABLE");

  const [tickets, setTickets] = useState<MonitoringTicket[]>([]);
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
  const [reporterName, setReporterName] = useState("");

  const lastFocusRefreshRef = useRef<number>(0);

  // Set default mode kartu di HP kecil & baca nama pelapor tersimpan
  useEffect(() => {
    const id = setTimeout(() => {
      if (window.innerWidth < 768) {
        setViewMode("CARD");
      }
      try {
        const saved = window.localStorage.getItem(REPORTER_STORAGE_KEY);
        if (saved) setReporterName(saved);
      } catch {
        // Abaikan jika storage diblokir
      }
    }, 0);
    return () => clearTimeout(id);
  }, []);

  function saveReporterName(name: string) {
    setReporterName(name);
    try {
      window.localStorage.setItem(REPORTER_STORAGE_KEY, name);
    } catch {
      // Abaikan
    }
  }

  // Ambil opsi dropdown dari SistemSAPA sekali saat mount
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

  const fetchTicketsData = useCallback(
    async (targetDate: string, includeSampaiTujuan: boolean) => {
      const params = new URLSearchParams({
        tanggal: targetDate,
        showSampaiTujuan: includeSampaiTujuan ? "1" : "0",
      });
      const res = await fetch(`/api/tickets?${params.toString()}`);
      const data = await res.json();
      if (!res.ok || !data.ok) {
        throw new Error(data.error || "Gagal memuat data shipment.");
      }
      return data as {
        tickets?: MonitoringTicket[];
        latestAvailableDate?: string | null;
        hiddenSampaiTujuanCount?: number;
      };
    },
    []
  );

  const loadTickets = useCallback(
    async (targetDate: string, includeSampaiTujuan: boolean) => {
      setLoading(true);
      setErrorMsg(null);
      try {
        const data = await fetchTicketsData(targetDate, includeSampaiTujuan);
        setTickets(data.tickets ?? []);
        setLatestAvailableDate(data.latestAvailableDate ?? null);
        setHiddenSampaiTujuanCount(data.hiddenSampaiTujuanCount ?? 0);
        setSelectedIds([]);
        setLastLoadedLabel(getWibTimeTag());
      } catch (err) {
        setErrorMsg(
          err instanceof Error ? err.message : "Gagal memuat data shipment."
        );
      } finally {
        setLoading(false);
      }
    },
    [fetchTicketsData]
  );

  useEffect(() => {
    let active = true;
    fetchTicketsData(tanggal, showSampaiTujuan)
      .then((data) => {
        if (!active) return;
        setTickets(data.tickets ?? []);
        setLatestAvailableDate(data.latestAvailableDate ?? null);
        setHiddenSampaiTujuanCount(data.hiddenSampaiTujuanCount ?? 0);
        setSelectedIds([]);
        setErrorMsg(null);
        setLastLoadedLabel(getWibTimeTag());
      })
      .catch((err) => {
        if (!active) return;
        setErrorMsg(
          err instanceof Error ? err.message : "Gagal memuat data shipment."
        );
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [tanggal, showSampaiTujuan, fetchTicketsData]);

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

  // Auto-refresh santai saat tab difokuskan kembali (cooldown 60 detik)
  useEffect(() => {
    function handleFocus() {
      const now = Date.now();
      if (now - lastFocusRefreshRef.current > 60_000) {
        lastFocusRefreshRef.current = now;
        loadTickets(tanggal, showSampaiTujuan);
      }
    }
    window.addEventListener("focus", handleFocus);
    return () => window.removeEventListener("focus", handleFocus);
  }, [tanggal, showSampaiTujuan, loadTickets]);

  function showToast(message: string) {
    setToastMsg(message);
    setTimeout(() => {
      setToastMsg((cur) => (cur === message ? null : cur));
    }, 3500);
  }

  async function handleSaveSingle(
    ticket: MonitoringTicket,
    payload: ReportPayload
  ) {
    const finalPayload: ReportPayload = {
      ...payload,
      nama_pejabat: payload.nama_pejabat || reporterName.trim() || null,
    };

    const res = await fetch(`/api/tickets/${ticket.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(finalPayload),
    });
    const data = await res.json();
    if (!res.ok || !data.ok) {
      throw new Error(data.error || "Gagal menyimpan laporan.");
    }

    const updated: MonitoringTicket = data.ticket;
    setTickets((prev) =>
      prev.map((row) =>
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
      )
    );
    showToast(`Laporan ${updated.shipment} tersimpan ke SistemSAPA!`);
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
        report: {
          ...payload,
          nama_pejabat: payload.nama_pejabat || reporterName.trim() || null,
        },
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

    setTickets((prev) =>
      prev.map((row) => {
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
      })
    );
    setSelectedIds([]);
    showToast(`${data.updatedCount} shipment berhasil diperbarui sekaligus!`);
  }

  // Statistik KPI
  const stats = useMemo(() => {
    let unresponded = 0;
    let critical = 0;
    let reported = 0;

    for (const t of tickets) {
      const isBelum =
        (t.status.trim().toLowerCase() === "belum" || t.status.trim() === "") &&
        !t.updated_by?.trim();
      if (isBelum) {
        unresponded += 1;
      } else {
        reported += 1;
      }

      const sla = (t.sla ?? "").trim();
      if (sla.startsWith("7.") || sla.startsWith("6.") || sla.startsWith("5.")) {
        critical += 1;
      }
    }

    return {
      total: tickets.length,
      unresponded,
      critical,
      reported,
    };
  }, [tickets]);

  // Filter daftar sesuai quickFilter + searchQuery
  const filteredTickets = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return tickets.filter((t) => {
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
        const hay = `${t.shipment} ${t.nama_konsumen ?? ""} ${t.kendala ?? ""}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [tickets, quickFilter, searchQuery]);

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

  return (
    <div className="space-y-5">
      {/* Toast Sukses */}
      {toastMsg && (
        <div className="fixed bottom-5 right-5 z-50 flex items-center gap-2 rounded-xl border-2 border-zinc-900 bg-[#10B981] px-4 py-3 text-sm font-extrabold text-white nb-shadow">
          <CheckCircle2 className="h-5 w-5 shrink-0" />
          <span>{toastMsg}</span>
        </div>
      )}

      {/* Bar Identitas Pelapor Toko (Opsional, diingat otomatis) */}
      <section className="flex flex-col gap-3 rounded-xl border-2 border-zinc-900 bg-white p-4 sm:flex-row sm:items-center sm:justify-between nb-shadow-sm">
        <div>
          <h1 className="text-lg font-black text-zinc-900 sm:text-xl">
            Daftar Pengiriman Pending — [{session.kode_toko}] {session.nama_toko}
          </h1>
          <p className="text-sm text-zinc-600">
            AC: <strong>{session.nama_ac || "-"}</strong> • AM:{" "}
            <strong>{session.nama_am || "-"}</strong>
            {lastLoadedLabel && ` • Terakhir dimuat: ${lastLoadedLabel}`}
          </p>
        </div>

        <div className="flex items-center gap-2">
          <UserCheck className="h-5 w-5 shrink-0 text-[#00529B]" />
          <input
            type="text"
            value={reporterName}
            onChange={(e) => saveReporterName(e.target.value)}
            placeholder="Nama Anda (mis: Budi COS)"
            aria-label="Nama Pelapor"
            maxLength={60}
            className="w-full rounded-xl border-2 border-zinc-900 bg-[#FFFDF5] px-3 py-2 text-sm font-bold text-zinc-900 placeholder:font-normal placeholder:text-zinc-400 sm:w-56"
          />
        </div>
      </section>

      {/* 4 Kartu Ringkas */}
      <KpiCards
        totalCount={stats.total}
        unrespondedCount={stats.unresponded}
        criticalCount={stats.critical}
        reportedCount={stats.reported}
        activeFilter={quickFilter}
        onSelectFilter={setQuickFilter}
      />

      {/* Toolbar Filter + Switch Tabel Excel / Kartu */}
      <section className="space-y-3 rounded-xl border-2 border-zinc-900 bg-white p-4 nb-shadow-sm">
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

            <div className="relative min-w-[220px] flex-1 sm:w-64">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-zinc-500" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Cari No. Shipment / Konsumen..."
                className="w-full rounded-xl border-2 border-zinc-900 bg-[#FFFDF5] py-2 pl-9 pr-3 text-sm font-bold text-zinc-900 placeholder:font-normal placeholder:text-zinc-400"
              />
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {/* Switch Mode Tabel Excel vs Kartu */}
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
              onClick={() => loadTickets(tanggal, showSampaiTujuan)}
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

        {/* Filter Status + Toggle Sampai Tujuan */}
        <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
          <div className="flex flex-wrap gap-1.5">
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

          <label className="inline-flex cursor-pointer items-center gap-2 text-xs font-bold text-zinc-700">
            <input
              type="checkbox"
              checked={showSampaiTujuan}
              onChange={(e) => handleToggleSampaiTujuan(e.target.checked)}
              className="h-4 w-4 accent-[#00529B]"
            />
            <span>
              Tampilkan yang sudah &ldquo;Sampai Tujuan&rdquo;
              {hiddenSampaiTujuanCount > 0
                ? ` (${hiddenSampaiTujuanCount} disembunyikan)`
                : ""}
            </span>
          </label>
        </div>
      </section>

      {/* Error Banner */}
      {errorMsg && (
        <div className="flex items-center gap-2 rounded-xl border-2 border-zinc-900 bg-red-50 p-4 text-sm font-bold text-[#E31E24]">
          <AlertCircle className="h-5 w-5 shrink-0" />
          <span>{errorMsg}</span>
        </div>
      )}

      {/* Floating / Sticky Batch Action Bar */}
      {selectedIds.length > 0 && (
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

      {/* Konten Daftar Shipment */}
      {loading ? (
        <div className="rounded-xl border-2 border-zinc-900 bg-white p-8 text-center text-base font-bold text-zinc-700 nb-shadow-sm">
          Memuat daftar shipment toko {session.kode_toko}...
        </div>
      ) : filteredTickets.length === 0 ? (
        <div className="rounded-xl border-2 border-zinc-900 bg-white p-8 text-center nb-shadow-sm">
          <p className="text-lg font-extrabold text-zinc-900">
            Tidak ada pendingan pada filter/tanggal ini
          </p>
          <p className="mt-1 text-sm text-zinc-600">
            {tickets.length === 0
              ? `Belum ada data pesanan tertunda yang diunggah HO untuk tanggal ${tanggal}.`
              : "Coba ubah filter status atau kata kunci pencarian."}
          </p>
          {tickets.length === 0 && latestAvailableDate && (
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
      ) : viewMode === "TABLE" ? (
        <SpreadsheetTable
          tickets={filteredTickets}
          options={options}
          selectedIds={selectedIds}
          onToggleSelect={toggleSelect}
          onToggleSelectAll={toggleSelectAll}
          onSaveRow={handleSaveSingle}
          onOpenDetail={(ticket) => setDrawerTickets([ticket])}
        />
      ) : (
        <TicketCardList
          tickets={filteredTickets}
          selectedIds={selectedIds}
          onToggleSelect={toggleSelect}
          onOpenReport={(ticket) => setDrawerTickets([ticket])}
        />
      )}

      {/* Modal Form Laporan (Mobile / Detail / Batch) */}
      {drawerTickets && drawerTickets.length > 0 && (
        <ReportDrawer
          tickets={drawerTickets}
          options={options}
          defaultReporterName={reporterName}
          onSaveReporterName={saveReporterName}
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
