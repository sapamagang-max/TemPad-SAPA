"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  Calendar,
  Check,
  CheckCircle2,
  Copy,
  Loader2,
  RefreshCw,
  Send,
  SlidersHorizontal,
  X,
} from "lucide-react";
import type { DropdownOptionsMap } from "@/components/ReportDrawer";
import { DEFAULT_PEMBATALAN_CATEGORIES } from "@/lib/ac-am-status";
import { formatWibLongDate } from "@/lib/date";
import type { MonitoringTicket, TokoSession } from "@/types/database";

const REPORTER_STORAGE_KEY = "tempad_sapa_reporter_name";
const PERSONIL_STORAGE_KEY = "tempad_sapa_last_personil";

type SlaReasonType = "KETERLAMBATAN" | "PEMBATALAN";

interface TicketDraft {
  reasonType: SlaReasonType;
  category: string;
  note: string;
}

const EMPTY_OPTIONS: DropdownOptionsMap = {
  status: [],
  kondisi_motor: [],
  grouping: [],
  status_konfirmasi: [],
  alasan_req_batal: [],
  alasan_pembatalan: [],
};

const RUSAK_MOTOR_SUBOPTIONS = [
  "Motor Rusak / Bengkel",
  "Tidak Ada Motor",
  "Driver Tidak Masuk",
];

function isTicketUnreported(ticket: MonitoringTicket): boolean {
  const s = (ticket.status ?? "").trim().toLowerCase();
  return (s === "" || s === "belum") && !ticket.updated_by?.trim();
}

function parseSavedDraft(ticket: MonitoringTicket): TicketDraft {
  const rawKendala = (ticket.kendala ?? "").trim();
  const upperKendala = rawKendala.toUpperCase();

  const knownPrefixes: Array<{ prefix: string; reasonType: SlaReasonType }> = [
    { prefix: "[REQ BATAL]", reasonType: "PEMBATALAN" },
    { prefix: "[AKAN DIKIRIM]", reasonType: "KETERLAMBATAN" },
    { prefix: "[BARANG DARI DC BELUM DIKIRIM]", reasonType: "KETERLAMBATAN" },
    {
      prefix: "[BARANG SUDAH DITERIMA TIDAK BISA POD]",
      reasonType: "KETERLAMBATAN",
    },
  ];

  for (const item of knownPrefixes) {
    if (upperKendala.startsWith(item.prefix)) {
      return {
        reasonType: item.reasonType,
        category: ticket.grouping?.trim() ?? "",
        note: rawKendala.slice(item.prefix.length).trim(),
      };
    }
  }

  return {
    reasonType:
      ticket.status.trim().toLowerCase() === "eskalasi pusat bantuan"
        ? "PEMBATALAN"
        : "KETERLAMBATAN",
    category: ticket.grouping?.trim() ?? "",
    note: rawKendala,
  };
}

function getCompactStatusChip(ticket: MonitoringTicket): {
  label: string;
  className: string;
} {
  if (isTicketUnreported(ticket)) {
    return {
      label: "Belum",
      className: "bg-amber-100 text-amber-800 border-amber-200",
    };
  }

  const rawKendala = (ticket.kendala ?? "").trim().toUpperCase();
  const statusLower = ticket.status.trim().toLowerCase();

  if (
    rawKendala.startsWith("[REQ BATAL]") ||
    statusLower === "eskalasi pusat bantuan"
  ) {
    return {
      label: "Req Batal",
      className: "bg-red-100 text-red-700 border-red-200",
    };
  }

  if (
    statusLower === "selesai" ||
    statusLower === "done" ||
    statusLower === "closed"
  ) {
    return {
      label: "Selesai",
      className: "bg-emerald-100 text-emerald-800 border-emerald-200",
    };
  }

  return {
    label: "Terisi",
    className: "bg-blue-100 text-[#00529B] border-blue-200",
  };
}

interface TokoWorkspaceProps {
  session: TokoSession;
  initialDate: string;
}

export function TokoWorkspace({ session, initialDate }: TokoWorkspaceProps) {
  const [tanggal, setTanggal] = useState(initialDate);
  const [showDatePicker, setShowDatePicker] = useState(false);
  const [showSampaiTujuan, setShowSampaiTujuan] = useState(false);
  const [isOnline, setIsOnline] = useState(true);

  const [tickets, setTickets] = useState<MonitoringTicket[]>([]);
  const [latestAvailableDate, setLatestAvailableDate] = useState<string | null>(
    null
  );
  const [hiddenSampaiTujuanCount, setHiddenSampaiTujuanCount] = useState(0);
  const [options, setOptions] = useState<DropdownOptionsMap>(EMPTY_OPTIONS);

  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [toastMsg, setToastMsg] = useState<string | null>(null);

  // Info petugas & kondisi motor
  const [namaPejabat, setNamaPejabat] = useState("");
  const [jumlahPersonil, setJumlahPersonil] = useState("");
  const [motorMode, setMotorMode] = useState<"BAIK" | "RUSAK">("BAIK");
  const [kondisiMotorDetail, setKondisiMotorDetail] = useState(
    "Motor Rusak / Bengkel"
  );

  // Seleksi order
  const [selectedIds, setSelectedIds] = useState<number[]>([]);
  const [copiedId, setCopiedId] = useState<number | null>(null);

  // Panel Alasan Utama (berlaku ke order tercentang yang tidak diatur khusus)
  const [sharedDraft, setSharedDraft] = useState<TicketDraft>({
    reasonType: "KETERLAMBATAN",
    category: "",
    note: "",
  });

  // Alasan khusus per order (via tombol "Atur")
  const [customDrafts, setCustomDrafts] = useState<Record<number, TicketDraft>>(
    {}
  );

  // Bottom-sheet edit per-order
  const [editingTicket, setEditingTicket] = useState<MonitoringTicket | null>(
    null
  );
  const [sheetDraft, setSheetDraft] = useState<TicketDraft>({
    reasonType: "KETERLAMBATAN",
    category: "",
    note: "",
  });

  const lastFocusRefreshRef = useRef<number>(0);
  const motorTouchedRef = useRef<boolean>(false);

  // Sinkron status online/offline
  useEffect(() => {
    const syncId = setTimeout(() => {
      if (typeof navigator !== "undefined") {
        setIsOnline(navigator.onLine);
      }
    }, 0);
    const onOnline = () => setIsOnline(true);
    const onOffline = () => setIsOnline(false);
    window.addEventListener("online", onOnline);
    window.addEventListener("offline", onOffline);
    return () => {
      clearTimeout(syncId);
      window.removeEventListener("online", onOnline);
      window.removeEventListener("offline", onOffline);
    };
  }, []);

  // Pulihkan nama COS & jumlah personil dari localStorage HP atau sesi
  useEffect(() => {
    const id = setTimeout(() => {
      try {
        const savedName = window.localStorage.getItem(REPORTER_STORAGE_KEY);
        if (savedName) {
          setNamaPejabat(savedName);
        } else if (session.actor_name) {
          setNamaPejabat(session.actor_name);
        }
        const savedPersonil = window.localStorage.getItem(PERSONIL_STORAGE_KEY);
        if (savedPersonil) setJumlahPersonil(savedPersonil);
      } catch {
        if (session.actor_name) setNamaPejabat(session.actor_name);
      }
    }, 0);
    return () => clearTimeout(id);
  }, [session.actor_name]);

  // Muat opsi dropdown dari database SistemSAPA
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

  const groupingOptions = useMemo(
    () => options.grouping.map((o) => o.label),
    [options.grouping]
  );

  const pembatalanOptions = useMemo(() => {
    const list = options.alasan_pembatalan ?? [];
    if (list.length > 0) return list.map((o) => o.label);
    return DEFAULT_PEMBATALAN_CATEGORIES;
  }, [options.alasan_pembatalan]);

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

  const applyTicketsPayload = useCallback(
    (data: {
      tickets?: MonitoringTicket[];
      latestAvailableDate?: string | null;
      hiddenSampaiTujuanCount?: number;
    }) => {
      const list = data.tickets ?? [];
      setTickets(list);
      setLatestAvailableDate(data.latestAvailableDate ?? null);
      setHiddenSampaiTujuanCount(data.hiddenSampaiTujuanCount ?? 0);
      setCustomDrafts({});

      if (!motorTouchedRef.current) {
        const ticketWithMotor = list.find((t) => Boolean(t.kondisi_motor?.trim()));
        if (ticketWithMotor?.kondisi_motor) {
          const motorVal = ticketWithMotor.kondisi_motor.trim();
          if (motorVal === "Motor Ready") {
            setMotorMode("BAIK");
          } else {
            setMotorMode("RUSAK");
            setKondisiMotorDetail(motorVal);
          }
        }
      }

      const firstWithPejabat = list.find((t) => Boolean(t.nama_pejabat?.trim()));
      if (firstWithPejabat?.nama_pejabat) {
        setNamaPejabat((prev) => prev || firstWithPejabat.nama_pejabat || "");
      }
      const firstWithPersonil = list.find(
        (t) => typeof t.jumlah_personil === "number"
      );
      if (typeof firstWithPersonil?.jumlah_personil === "number") {
        setJumlahPersonil(
          (prev) => prev || String(firstWithPersonil.jumlah_personil)
        );
      }

      const unreportedIds = list
        .filter((t) => isTicketUnreported(t))
        .map((t) => t.id);

      if (unreportedIds.length > 0) {
        setSelectedIds(unreportedIds);
      } else if (list.length === 1) {
        setSelectedIds([list[0].id]);
        const existing = parseSavedDraft(list[0]);
        if (existing.category) {
          setSharedDraft(existing);
        }
      } else {
        setSelectedIds([]);
      }
    },
    []
  );

  const loadTickets = useCallback(
    async (targetDate: string, includeSampaiTujuan: boolean) => {
      setLoading(true);
      setErrorMsg(null);
      try {
        const data = await fetchTicketsData(targetDate, includeSampaiTujuan);
        applyTicketsPayload(data);
      } catch (err) {
        setErrorMsg(
          err instanceof Error ? err.message : "Gagal memuat data shipment."
        );
      } finally {
        setLoading(false);
      }
    },
    [fetchTicketsData, applyTicketsPayload]
  );

  useEffect(() => {
    let active = true;
    fetchTicketsData(tanggal, showSampaiTujuan)
      .then((data) => {
        if (!active) return;
        applyTicketsPayload(data);
        setErrorMsg(null);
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
  }, [tanggal, showSampaiTujuan, fetchTicketsData, applyTicketsPayload]);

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

  function handleNamaPejabatChange(value: string) {
    setNamaPejabat(value);
    try {
      window.localStorage.setItem(REPORTER_STORAGE_KEY, value);
    } catch {
      // Abaikan
    }
  }

  function handlePersonilChange(value: string) {
    setJumlahPersonil(value);
    try {
      window.localStorage.setItem(PERSONIL_STORAGE_KEY, value);
    } catch {
      // Abaikan
    }
  }

  function copyShipment(e: React.MouseEvent, ticket: MonitoringTicket) {
    e.stopPropagation();
    navigator.clipboard?.writeText(ticket.shipment).catch(() => {});
    setCopiedId(ticket.id);
    setTimeout(
      () => setCopiedId((cur) => (cur === ticket.id ? null : cur)),
      1500
    );
  }

  function toggleSelect(id: number) {
    setSelectedIds((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]
    );
  }

  function updateSharedDraft(patch: Partial<TicketDraft>) {
    setSharedDraft((prev) => {
      const next = { ...prev, ...patch };
      if (patch.reasonType && patch.reasonType !== prev.reasonType) {
        const pool =
          patch.reasonType === "KETERLAMBATAN"
            ? groupingOptions
            : pembatalanOptions;
        if (!pool.includes(next.category)) {
          next.category = "";
        }
      }
      return next;
    });
  }

  function openSingleTicketSheet(
    e: React.MouseEvent,
    ticket: MonitoringTicket
  ) {
    e.stopPropagation();
    const existingCustom = customDrafts[ticket.id];
    const fromDb = parseSavedDraft(ticket);
    const initial =
      existingCustom ??
      (fromDb.category
        ? fromDb
        : sharedDraft.category
          ? sharedDraft
          : fromDb);
    setSheetDraft(initial);
    setEditingTicket(ticket);
  }

  function saveSingleTicketSheet() {
    if (!editingTicket) return;
    if (!sheetDraft.category.trim()) {
      setErrorMsg("Pilih alasan terlebih dahulu sebelum menyimpan.");
      return;
    }
    setCustomDrafts((prev) => ({
      ...prev,
      [editingTicket.id]: { ...sheetDraft },
    }));
    setSelectedIds((prev) =>
      prev.includes(editingTicket.id) ? prev : [...prev, editingTicket.id]
    );
    setEditingTicket(null);
    setErrorMsg(null);
    showToast(`Alasan untuk ${editingTicket.shipment} disiapkan.`);
  }

  function getEffectiveDraftForTicket(
    ticket: MonitoringTicket
  ): { draft: TicketDraft; source: "CUSTOM" | "SHARED" | "DB" | "EMPTY" } {
    if (customDrafts[ticket.id]) {
      return { draft: customDrafts[ticket.id], source: "CUSTOM" };
    }
    if (sharedDraft.category.trim()) {
      return { draft: sharedDraft, source: "SHARED" };
    }
    const dbDraft = parseSavedDraft(ticket);
    if (dbDraft.category.trim()) {
      return { draft: dbDraft, source: "DB" };
    }
    return {
      draft: { reasonType: sharedDraft.reasonType, category: "", note: "" },
      source: "EMPTY",
    };
  }

  const unreportedIds = useMemo(
    () => tickets.filter((t) => isTicketUnreported(t)).map((t) => t.id),
    [tickets]
  );

  const sharedOverrideCount = useMemo(
    () => selectedIds.filter((id) => Boolean(customDrafts[id])).length,
    [selectedIds, customDrafts]
  );

  const sharedDropdownItems =
    sharedDraft.reasonType === "PEMBATALAN"
      ? pembatalanOptions
      : groupingOptions;

  const sheetDropdownItems =
    sheetDraft.reasonType === "PEMBATALAN"
      ? pembatalanOptions
      : groupingOptions;

  async function handleSubmitReport(e: React.FormEvent) {
    e.preventDefault();
    setErrorMsg(null);

    const cleanNama = namaPejabat.trim();
    if (!cleanNama) {
      setErrorMsg("Isi Nama Kepala Toko / Pelapor terlebih dahulu.");
      return;
    }

    const parsedPersonil = Number(jumlahPersonil.trim());
    if (
      jumlahPersonil.trim() === "" ||
      !Number.isInteger(parsedPersonil) ||
      parsedPersonil < 0 ||
      parsedPersonil > 99
    ) {
      setErrorMsg("Isi Jumlah Personil Bertugas dengan angka 0–99.");
      return;
    }

    if (selectedIds.length === 0) {
      setErrorMsg("Centang minimal 1 No. Shipment yang ingin dilaporkan.");
      return;
    }

    const targetTickets = tickets.filter((t) => selectedIds.includes(t.id));
    for (const ticket of targetTickets) {
      const { draft } = getEffectiveDraftForTicket(ticket);
      if (!draft.category.trim()) {
        setErrorMsg(
          `Pilih Alasan (${
            draft.reasonType === "PEMBATALAN" ? "Pembatalan" : "Keterlambatan"
          }) terlebih dahulu.`
        );
        return;
      }
    }

    const kondisiMotorValue =
      motorMode === "BAIK"
        ? "Motor Ready"
        : kondisiMotorDetail || "Motor Rusak / Bengkel";

    const groups = new Map<
      string,
      {
        ticketIds: number[];
        report: {
          status: string;
          kondisi_motor: string;
          jumlah_personil: number;
          nama_pejabat: string;
          grouping: string;
          kendala: string | null;
        };
      }
    >();

    for (const ticket of targetTickets) {
      const { draft } = getEffectiveDraftForTicket(ticket);
      const cleanCategory = draft.category.trim();
      const cleanNote = draft.note.trim();

      const isAlreadyDelivered =
        draft.reasonType === "KETERLAMBATAN" &&
        (cleanCategory === "Sudah Terkirim (Belum Update)" ||
          cleanCategory.toLowerCase().includes("sudah diterima") ||
          cleanCategory.toLowerCase().includes("sudah terkirim"));

      const report =
        draft.reasonType === "PEMBATALAN"
          ? {
              status: "Eskalasi Pusat Bantuan",
              kondisi_motor: kondisiMotorValue,
              jumlah_personil: parsedPersonil,
              nama_pejabat: cleanNama,
              grouping: cleanCategory,
              kendala: cleanNote ? `[REQ BATAL] ${cleanNote}` : "[REQ BATAL]",
            }
          : {
              status: isAlreadyDelivered ? "Selesai" : "Proses",
              kondisi_motor: kondisiMotorValue,
              jumlah_personil: parsedPersonil,
              nama_pejabat: cleanNama,
              grouping: cleanCategory,
              kendala: cleanNote || null,
            };

      const key = JSON.stringify(report);
      const existing = groups.get(key);
      if (existing) {
        existing.ticketIds.push(ticket.id);
      } else {
        groups.set(key, { ticketIds: [ticket.id], report });
      }
    }

    setSaving(true);
    try {
      const updatedRows: MonitoringTicket[] = [];

      for (const group of groups.values()) {
        if (group.ticketIds.length === 1) {
          const res = await fetch(`/api/tickets/${group.ticketIds[0]}`, {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(group.report),
          });
          const data = await res.json();
          if (!res.ok || !data.ok) {
            throw new Error(data.error || "Gagal menyimpan laporan.");
          }
          updatedRows.push(data.ticket as MonitoringTicket);
        } else {
          const res = await fetch("/api/tickets/batch-update", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              ticketIds: group.ticketIds,
              report: group.report,
            }),
          });
          const data = await res.json();
          if (!res.ok || !data.ok) {
            throw new Error(data.error || "Gagal menyimpan laporan.");
          }
          updatedRows.push(...((data.tickets ?? []) as MonitoringTicket[]));
        }
      }

      const updatedMap = new Map<string, MonitoringTicket>();
      for (const u of updatedRows) {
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

      const submittedSet = new Set(selectedIds);
      setSelectedIds((prev) => prev.filter((id) => !submittedSet.has(id)));
      setCustomDrafts((prev) => {
        const next = { ...prev };
        for (const id of submittedSet) {
          delete next[id];
        }
        return next;
      });
      setSharedDraft((prev) => ({ ...prev, note: "" }));

      showToast(`Terkirim! ${updatedRows.length} order masuk ke SistemSAPA.`);
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : "Gagal mengirim laporan."
      );
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="space-y-3">
      {/* Toast Sukses Mobile */}
      {toastMsg && (
        <div className="fixed bottom-20 left-3.5 right-3.5 z-50 mx-auto flex max-w-md items-center gap-2 rounded-2xl bg-[#107C41] px-4 py-3 text-sm font-bold text-white shadow-lg">
          <CheckCircle2 className="h-4.5 w-4.5 shrink-0" />
          <span>{toastMsg}</span>
        </div>
      )}

      {/* Bar Kontrol Tanggal & Sync Ringkas */}
      <div className="flex items-center justify-between gap-2">
        <button
          type="button"
          onClick={() => setShowDatePicker((v) => !v)}
          className="inline-flex min-h-[38px] min-w-0 items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3 py-1.5 text-xs font-bold text-slate-700 shadow-2xs active:bg-slate-50"
        >
          <Calendar className="h-3.5 w-3.5 shrink-0 text-[#00529B]" />
          <span className="truncate">{formatWibLongDate(tanggal)}</span>
        </button>

        <div className="flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            onClick={() => loadTickets(tanggal, showSampaiTujuan)}
            disabled={loading}
            className="inline-flex min-h-[38px] items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3 py-1.5 text-xs font-bold text-slate-700 shadow-2xs active:bg-slate-50 disabled:opacity-60"
          >
            <RefreshCw
              className={`h-3.5 w-3.5 text-[#00529B] ${loading ? "animate-spin" : ""}`}
            />
            <span>Refresh</span>
          </button>

          <span
            title={isOnline ? "Online" : "Offline"}
            className={`inline-flex min-h-[38px] items-center gap-1.5 rounded-xl border px-2.5 text-[11px] font-bold ${
              isOnline
                ? "border-emerald-200 bg-emerald-50 text-emerald-700"
                : "border-red-200 bg-red-50 text-red-700"
            }`}
          >
            <span
              className={`h-2 w-2 rounded-full ${
                isOnline ? "bg-emerald-500" : "bg-red-500"
              }`}
            />
            <span className="hidden sm:inline">
              {isOnline ? "Online" : "Offline"}
            </span>
          </span>
        </div>
      </div>

      {showDatePicker && (
        <div className="flex items-center gap-2 rounded-2xl border border-slate-200 bg-white p-3 shadow-xs">
          <Calendar className="h-4 w-4 text-[#00529B]" />
          <input
            type="date"
            value={tanggal}
            onChange={(e) => {
              setLoading(true);
              setErrorMsg(null);
              setTanggal(e.target.value);
              setShowDatePicker(false);
            }}
            className="flex-1 bg-transparent text-sm font-bold text-slate-900 focus:outline-none"
          />
          <button
            type="button"
            onClick={() => setShowDatePicker(false)}
            className="rounded-lg bg-slate-100 px-3 py-1.5 text-xs font-bold text-slate-700"
          >
            Tutup
          </button>
        </div>
      )}

      <form
        id="toko-report-form"
        onSubmit={handleSubmitReport}
        className="space-y-3"
      >
        {/* Kartu 1: Petugas & Kondisi Motor (Kompak 1 Baris di HP) */}
        <section className="space-y-2.5 rounded-2xl border border-slate-200 bg-white p-3.5 shadow-2xs">
          <div className="grid grid-cols-12 gap-2">
            <div className="col-span-8">
              <label
                htmlFor="toko-cos-name"
                className="block text-xs font-bold text-slate-600"
              >
                Nama COS / Pelapor <span className="text-red-500">*</span>
              </label>
              <input
                id="toko-cos-name"
                type="text"
                value={namaPejabat}
                onChange={(e) => handleNamaPejabatChange(e.target.value)}
                placeholder="Nama pejabat..."
                maxLength={80}
                className="mt-1 min-h-[44px] w-full rounded-xl border border-slate-300 bg-white px-3 text-[15px] font-semibold text-slate-900 placeholder:text-sm placeholder:font-normal placeholder:text-slate-400 focus:border-[#00529B] focus:outline-none focus:ring-2 focus:ring-[#00529B]/15"
              />
            </div>

            <div className="col-span-4">
              <label
                htmlFor="toko-personil-count"
                className="block text-xs font-bold text-slate-600"
              >
                Personil <span className="text-red-500">*</span>
              </label>
              <input
                id="toko-personil-count"
                type="number"
                inputMode="numeric"
                min={0}
                max={99}
                value={jumlahPersonil}
                onChange={(e) => handlePersonilChange(e.target.value)}
                placeholder="3"
                className="mt-1 min-h-[44px] w-full rounded-xl border border-slate-300 bg-white px-3 text-center text-[15px] font-bold text-slate-900 placeholder:text-sm placeholder:font-normal placeholder:text-slate-400 focus:border-[#00529B] focus:outline-none focus:ring-2 focus:ring-[#00529B]/15"
              />
            </div>
          </div>

          <div>
            <p className="text-xs font-bold text-slate-600">
              Kondisi Motor Toko <span className="text-red-500">*</span>
            </p>
            <div className="mt-1.5 grid grid-cols-2 gap-2">
              {(
                [
                  { id: "BAIK", label: "✓ Motor Baik" },
                  { id: "RUSAK", label: "⚠ Motor Rusak" },
                ] as const
              ).map((opt) => {
                const checked = motorMode === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => {
                      motorTouchedRef.current = true;
                      setMotorMode(opt.id);
                    }}
                    className={`min-h-[42px] rounded-xl border px-3 text-sm font-bold transition-all active:scale-[0.98] ${
                      checked
                        ? opt.id === "BAIK"
                          ? "border-[#107C41] bg-emerald-50 text-[#107C41] ring-1 ring-[#107C41]/25"
                          : "border-red-600 bg-red-50 text-red-700 ring-1 ring-red-600/25"
                        : "border-slate-200 bg-slate-50 text-slate-600 hover:bg-slate-100"
                    }`}
                  >
                    {opt.label}
                  </button>
                );
              })}
            </div>

            {motorMode === "RUSAK" && (
              <div className="mt-2 flex flex-wrap gap-1.5">
                {RUSAK_MOTOR_SUBOPTIONS.map((sub) => (
                  <button
                    key={sub}
                    type="button"
                    onClick={() => {
                      motorTouchedRef.current = true;
                      setKondisiMotorDetail(sub);
                    }}
                    className={`rounded-full border px-3 py-1.5 text-xs font-bold transition-colors ${
                      kondisiMotorDetail === sub
                        ? "border-red-600 bg-red-600 text-white"
                        : "border-slate-200 bg-slate-50 text-slate-600 hover:bg-slate-100"
                    }`}
                  >
                    {sub}
                  </button>
                ))}
              </div>
            )}
          </div>
        </section>

        {/* Kartu 2: Daftar Order — Ultra Bersih (Hanya No. Shipment & Nama Konsumen) */}
        <section className="rounded-2xl border border-slate-200 bg-white p-3.5 shadow-2xs">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="text-sm font-extrabold text-slate-900">
                Data No. Shipment ({tickets.length})
              </h2>
              <p className="text-[11px] text-slate-500">
                Centang order yang ingin dilaporkan
              </p>
            </div>

            {tickets.length > 0 && (
              <div className="flex items-center gap-1.5">
                {unreportedIds.length > 0 &&
                  unreportedIds.length < tickets.length && (
                    <button
                      type="button"
                      onClick={() => setSelectedIds(unreportedIds)}
                      className="rounded-lg border border-amber-200 bg-amber-50 px-2.5 py-1.5 text-xs font-bold text-amber-800 active:scale-95"
                    >
                      Belum ({unreportedIds.length})
                    </button>
                  )}
                <button
                  type="button"
                  onClick={() =>
                    setSelectedIds(
                      selectedIds.length === tickets.length
                        ? []
                        : tickets.map((t) => t.id)
                    )
                  }
                  className="rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs font-bold text-slate-700 active:scale-95"
                >
                  {selectedIds.length === tickets.length
                    ? "Lepas Semua"
                    : "Pilih Semua"}
                </button>
              </div>
            )}
          </div>

          {loading ? (
            <div className="mt-3 flex items-center justify-center gap-2 rounded-xl border border-slate-100 bg-slate-50 py-8 text-xs font-semibold text-slate-500">
              <Loader2 className="h-4 w-4 animate-spin text-[#00529B]" />
              <span>Memuat daftar shipment...</span>
            </div>
          ) : tickets.length === 0 ? (
            <div className="mt-3 rounded-xl border border-dashed border-slate-200 bg-slate-50 px-4 py-6 text-center">
              <p className="text-sm font-bold text-slate-700">
                Tidak ada order pending hari ini
              </p>
              <p className="mt-0.5 text-xs text-slate-500">
                Tanggal {tanggal} sudah bersih atau belum ada data baru dari HO.
              </p>
              {latestAvailableDate && (
                <button
                  type="button"
                  onClick={() => {
                    setLoading(true);
                    setErrorMsg(null);
                    setTanggal(latestAvailableDate);
                  }}
                  className="mt-3 inline-flex items-center gap-1.5 rounded-xl bg-white px-3.5 py-2 text-xs font-bold text-[#00529B] ring-1 ring-slate-200 active:bg-slate-50"
                >
                  <Calendar className="h-3.5 w-3.5" />
                  <span>Cek Data Terakhir ({latestAvailableDate})</span>
                </button>
              )}
            </div>
          ) : (
            <div className="mt-3 space-y-2">
              {tickets.map((ticket) => {
                const checked = selectedIds.includes(ticket.id);
                const statusChip = getCompactStatusChip(ticket);
                const customDraft = customDrafts[ticket.id];
                const savedDraft = parseSavedDraft(ticket);

                const previewReason = customDraft
                  ? `${customDraft.reasonType === "PEMBATALAN" ? "Pembatalan" : "Keterlambatan"}: ${customDraft.category}`
                  : savedDraft.category && !isTicketUnreported(ticket)
                    ? `${savedDraft.reasonType === "PEMBATALAN" ? "Pembatalan" : "Keterlambatan"}: ${savedDraft.category}`
                    : null;

                return (
                  <div
                    key={ticket.id}
                    onClick={() => toggleSelect(ticket.id)}
                    className={`flex cursor-pointer items-center gap-2.5 rounded-xl border p-3 transition-all active:scale-[0.995] ${
                      checked
                        ? "border-[#00529B] bg-blue-50/40 ring-1 ring-[#00529B]/20"
                        : "border-slate-200 bg-white hover:bg-slate-50/70"
                    }`}
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() => {}}
                      aria-label={`Pilih shipment ${ticket.shipment}`}
                      className="h-5 w-5 shrink-0 cursor-pointer rounded accent-[#00529B]"
                    />

                    {/* Hanya No. Shipment & Nama Konsumen */}
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1">
                        <span className="truncate font-mono text-sm font-extrabold text-slate-900">
                          {ticket.shipment}
                        </span>
                        <button
                          type="button"
                          onClick={(e) => copyShipment(e, ticket)}
                          aria-label="Salin nomor shipment"
                          className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-slate-400 hover:bg-white hover:text-slate-700"
                        >
                          {copiedId === ticket.id ? (
                            <Check className="h-3.5 w-3.5 text-emerald-600" />
                          ) : (
                            <Copy className="h-3.5 w-3.5" />
                          )}
                        </button>
                      </div>

                      <p className="truncate text-sm font-semibold text-slate-700">
                        {ticket.nama_konsumen || "-"}
                      </p>

                      {previewReason && (
                        <p className="mt-0.5 truncate text-[11px] font-semibold text-[#00529B]">
                          {customDraft ? "Diatur khusus: " : "Sudah diisi: "}
                          {previewReason}
                        </p>
                      )}
                    </div>

                    {/* Status Chip & Tombol Atur Beda */}
                    <div className="flex shrink-0 flex-col items-end gap-1.5">
                      <span
                        className={`rounded-full border px-2 py-0.5 text-[10px] font-bold ${statusChip.className}`}
                      >
                        {statusChip.label}
                      </span>

                      <button
                        type="button"
                        onClick={(e) => openSingleTicketSheet(e, ticket)}
                        className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2 py-1 text-[11px] font-bold text-slate-600 hover:border-slate-300 hover:bg-slate-50"
                      >
                        <SlidersHorizontal className="h-3 w-3" />
                        <span>Atur</span>
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          {hiddenSampaiTujuanCount > 0 && (
            <label className="mt-3 inline-flex cursor-pointer items-center gap-1.5 text-[11px] font-medium text-slate-500">
              <input
                type="checkbox"
                checked={showSampaiTujuan}
                onChange={(e) => {
                  setLoading(true);
                  setErrorMsg(null);
                  setShowSampaiTujuan(e.target.checked);
                }}
                className="h-3.5 w-3.5 rounded accent-[#00529B]"
              />
              <span>
                Tampilkan yang sudah &ldquo;Sampai Tujuan&rdquo; (
                {hiddenSampaiTujuanCount})
              </span>
            </label>
          )}
        </section>

        {/* Kartu 3: 1 Panel Alasan Bersama (Super Ringkas & Jelas) */}
        {tickets.length > 0 && (
          <section className="space-y-2.5 rounded-2xl border border-slate-200 bg-white p-3.5 shadow-2xs">
            <div>
              <h2 className="text-sm font-extrabold text-slate-900">
                Alasan Pendingan
              </h2>
              <p className="text-[11px] text-slate-500">
                {selectedIds.length === 0
                  ? "Centang order di atas untuk mengisi alasan"
                  : sharedOverrideCount > 0
                    ? `Berlaku ke ${selectedIds.length - sharedOverrideCount} order (${sharedOverrideCount} order diatur terpisah)`
                    : `Berlaku untuk ${selectedIds.length} order tercentang`}
              </p>
            </div>

            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                onClick={() =>
                  updateSharedDraft({ reasonType: "KETERLAMBATAN" })
                }
                className={`flex min-h-[44px] items-center justify-center gap-1.5 rounded-xl border px-3 text-sm font-bold transition-all active:scale-[0.98] ${
                  sharedDraft.reasonType === "KETERLAMBATAN"
                    ? "border-[#DB2777] bg-[#FDF2F8] text-[#9D174D] ring-1 ring-[#DB2777]/25"
                    : "border-slate-200 bg-slate-50 text-slate-600 hover:bg-slate-100"
                }`}
              >
                <span
                  className={`h-2.5 w-2.5 rounded-full ${
                    sharedDraft.reasonType === "KETERLAMBATAN"
                      ? "bg-[#DB2777]"
                      : "bg-slate-300"
                  }`}
                />
                <span>Keterlambatan</span>
              </button>

              <button
                type="button"
                onClick={() => updateSharedDraft({ reasonType: "PEMBATALAN" })}
                className={`flex min-h-[44px] items-center justify-center gap-1.5 rounded-xl border px-3 text-sm font-bold transition-all active:scale-[0.98] ${
                  sharedDraft.reasonType === "PEMBATALAN"
                    ? "border-[#B91C1C] bg-[#FEF2F2] text-[#991B1B] ring-1 ring-[#B91C1C]/25"
                    : "border-slate-200 bg-slate-50 text-slate-600 hover:bg-slate-100"
                }`}
              >
                <span
                  className={`h-2.5 w-2.5 rounded-full ${
                    sharedDraft.reasonType === "PEMBATALAN"
                      ? "bg-[#B91C1C]"
                      : "bg-slate-300"
                  }`}
                />
                <span>Pembatalan</span>
              </button>
            </div>

            <select
              aria-label="Pilih alasan"
              value={sharedDraft.category}
              onChange={(e) =>
                updateSharedDraft({ category: e.target.value })
              }
              className="min-h-[46px] w-full rounded-xl border border-slate-300 bg-white px-3 text-sm font-bold text-slate-900 focus:border-[#00529B] focus:outline-none focus:ring-2 focus:ring-[#00529B]/15"
            >
              <option value="">
                {sharedDraft.reasonType === "PEMBATALAN"
                  ? "-- Pilih Alasan Pembatalan --"
                  : "-- Pilih Alasan Keterlambatan --"}
              </option>
              {Boolean(sharedDraft.category) &&
                !sharedDropdownItems.includes(sharedDraft.category) && (
                  <option value={sharedDraft.category}>
                    {sharedDraft.category}
                  </option>
                )}
              {sharedDropdownItems.map((label) => (
                <option key={label} value={label}>
                  {label}
                </option>
              ))}
            </select>

            <input
              type="text"
              value={sharedDraft.note}
              onChange={(e) => updateSharedDraft({ note: e.target.value })}
              placeholder={
                sharedDraft.reasonType === "PEMBATALAN"
                  ? "Catatan pembatalan singkat (opsional)"
                  : "Catatan keterlambatan singkat (opsional)"
              }
              maxLength={300}
              className="min-h-[44px] w-full rounded-xl border border-slate-200 bg-slate-50/70 px-3 text-sm text-slate-900 placeholder:text-slate-400 focus:border-[#00529B] focus:bg-white focus:outline-none"
            />
          </section>
        )}

        {errorMsg && (
          <div className="flex items-start gap-2 rounded-2xl border border-red-200 bg-red-50 px-3.5 py-3 text-xs font-bold text-red-700">
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
            <span>{errorMsg}</span>
          </div>
        )}
      </form>

      {/* Sticky Bottom Bar Khusus HP (Selalu Mudah Dijangkau Jempol) */}
      <div className="fixed inset-x-0 bottom-0 z-30 border-t border-slate-200 bg-white/95 px-3.5 py-3 backdrop-blur-sm">
        <div className="mx-auto max-w-lg">
          <button
            type="submit"
            form="toko-report-form"
            disabled={saving || loading || selectedIds.length === 0}
            className="flex min-h-[48px] w-full items-center justify-center gap-2 rounded-xl bg-[#00529B] px-4 text-sm font-extrabold text-white shadow-sm transition hover:bg-[#003F7D] active:scale-[0.99] disabled:opacity-50"
          >
            {saving ? (
              <Loader2 className="h-4.5 w-4.5 animate-spin" />
            ) : (
              <Send className="h-4 w-4" />
            )}
            <span>
              {saving
                ? "Mengirim Laporan..."
                : selectedIds.length === 0
                  ? "Pilih Order Terlebih Dahulu"
                  : `Kirim Laporan (${selectedIds.length} Order)`}
            </span>
          </button>
        </div>
      </div>

      {/* Bottom Sheet: Atur Alasan Khusus 1 Shipment */}
      {editingTicket && (
        <div className="fixed inset-0 z-50 flex items-end justify-center bg-slate-900/50 sm:items-center sm:p-4">
          <div
            className="fixed inset-0"
            onClick={() => setEditingTicket(null)}
            aria-hidden="true"
          />
          <div className="relative z-10 w-full max-w-lg rounded-t-3xl bg-white p-4 pb-6 shadow-2xl sm:rounded-2xl">
            <div className="mx-auto mb-3 h-1 w-10 rounded-full bg-slate-300 sm:hidden" />

            <div className="flex items-start justify-between gap-3 border-b border-slate-100 pb-3">
              <div className="min-w-0">
                <p className="text-[11px] font-bold uppercase tracking-wider text-[#00529B]">
                  Atur Khusus Order Ini
                </p>
                <p className="mt-0.5 truncate font-mono text-base font-extrabold text-slate-900">
                  {editingTicket.shipment}
                </p>
                <p className="truncate text-sm font-semibold text-slate-600">
                  {editingTicket.nama_konsumen || "-"}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setEditingTicket(null)}
                aria-label="Tutup"
                className="rounded-xl border border-slate-200 bg-slate-50 p-2 text-slate-500"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            {(editingTicket.kendala || editingTicket.updated_by) && (
              <div className="mt-3 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">
                <strong>Catatan tersimpan:</strong>{" "}
                {editingTicket.kendala || editingTicket.status}
                {editingTicket.updated_by
                  ? ` (${editingTicket.updated_by})`
                  : ""}
              </div>
            )}

            <div className="mt-3.5 space-y-3">
              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  onClick={() =>
                    setSheetDraft((prev) => ({
                      ...prev,
                      reasonType: "KETERLAMBATAN",
                      category: groupingOptions.includes(prev.category)
                        ? prev.category
                        : "",
                    }))
                  }
                  className={`min-h-[44px] rounded-xl border text-sm font-bold ${
                    sheetDraft.reasonType === "KETERLAMBATAN"
                      ? "border-[#DB2777] bg-[#FDF2F8] text-[#9D174D]"
                      : "border-slate-200 bg-slate-50 text-slate-600"
                  }`}
                >
                  Keterlambatan
                </button>
                <button
                  type="button"
                  onClick={() =>
                    setSheetDraft((prev) => ({
                      ...prev,
                      reasonType: "PEMBATALAN",
                      category: pembatalanOptions.includes(prev.category)
                        ? prev.category
                        : "",
                    }))
                  }
                  className={`min-h-[44px] rounded-xl border text-sm font-bold ${
                    sheetDraft.reasonType === "PEMBATALAN"
                      ? "border-[#B91C1C] bg-[#FEF2F2] text-[#991B1B]"
                      : "border-slate-200 bg-slate-50 text-slate-600"
                  }`}
                >
                  Pembatalan
                </button>
              </div>

              <select
                value={sheetDraft.category}
                onChange={(e) =>
                  setSheetDraft((prev) => ({ ...prev, category: e.target.value }))
                }
                className="min-h-[46px] w-full rounded-xl border border-slate-300 bg-white px-3 text-sm font-bold text-slate-900 focus:border-[#00529B] focus:outline-none"
              >
                <option value="">
                  {sheetDraft.reasonType === "PEMBATALAN"
                    ? "-- Pilih Alasan Pembatalan --"
                    : "-- Pilih Alasan Keterlambatan --"}
                </option>
                {Boolean(sheetDraft.category) &&
                  !sheetDropdownItems.includes(sheetDraft.category) && (
                    <option value={sheetDraft.category}>
                      {sheetDraft.category}
                    </option>
                  )}
                {sheetDropdownItems.map((label) => (
                  <option key={label} value={label}>
                    {label}
                  </option>
                ))}
              </select>

              <input
                type="text"
                value={sheetDraft.note}
                onChange={(e) =>
                  setSheetDraft((prev) => ({ ...prev, note: e.target.value }))
                }
                placeholder="Catatan singkat (opsional)"
                maxLength={300}
                className="min-h-[44px] w-full rounded-xl border border-slate-200 bg-slate-50 px-3 text-sm text-slate-900 focus:border-[#00529B] focus:bg-white focus:outline-none"
              />

              <div className="flex gap-2 pt-1">
                {customDrafts[editingTicket.id] && (
                  <button
                    type="button"
                    onClick={() => {
                      const targetId = editingTicket.id;
                      setCustomDrafts((prev) => {
                        const next = { ...prev };
                        delete next[targetId];
                        return next;
                      });
                      setEditingTicket(null);
                    }}
                    className="min-h-[46px] rounded-xl border border-slate-200 px-3.5 text-xs font-bold text-slate-600"
                  >
                    Ikut Utama
                  </button>
                )}
                <button
                  type="button"
                  onClick={saveSingleTicketSheet}
                  className="min-h-[46px] flex-1 rounded-xl bg-[#00529B] px-4 text-sm font-extrabold text-white"
                >
                  Simpan Alasan Order Ini
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
