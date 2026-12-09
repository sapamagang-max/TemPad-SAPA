"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  Calendar,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  Loader2,
  RefreshCw,
  Send,
} from "lucide-react";
import type { DropdownOptionsMap } from "@/components/ReportDrawer";
import { formatWibLongDate, shiftWibDate } from "@/lib/date";
import { readDeviceCache, writeDeviceCache } from "@/lib/device-cache";
import { isTicketDone } from "@/lib/utils";
import type { MonitoringTicket, TokoSession } from "@/types/database";

const REPORTER_STORAGE_KEY = "tempad_sapa_reporter_name";
const PERSONIL_STORAGE_KEY = "tempad_sapa_last_personil";
const TOKO_OPTIONS_CACHE_KEY = "tempad_sapa_toko_options_v1";
const TOKO_OPTIONS_TTL_MS = 30 * 60 * 1000;
const TOKO_TICKETS_TTL_MS = 5 * 60 * 1000;

interface TokoTicketsCachePayload {
  yesterdayTanggal?: string;
  tickets?: MonitoringTicket[];
  yesterdayTickets?: MonitoringTicket[];
  latestAvailableDate?: string | null;
  hiddenSampaiTujuanCount?: number;
  yesterdayHiddenSampaiTujuanCount?: number;
}

function getTokoCacheKey(
  kodeToko: string,
  targetDate: string,
  includeSampaiTujuan: boolean
): string {
  return `tempad:toko:v2:${kodeToko.toUpperCase()}:${targetDate}:${includeSampaiTujuan ? "all" : "nosampai"}`;
}

interface OrderEditDraft {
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

function isTicketSent(ticket: MonitoringTicket): boolean {
  const s = (ticket.status ?? "").trim().toLowerCase();
  return Boolean(ticket.updated_by?.trim()) || (s !== "" && s !== "belum");
}

function cleanNotePrefix(raw: string | null | undefined): string {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return "";
  const prefixes = [
    "[REQ BATAL]",
    "[AKAN DIKIRIM]",
    "[BARANG DARI DC BELUM DIKIRIM]",
    "[BARANG SUDAH DITERIMA TIDAK BISA POD]",
  ];
  for (const p of prefixes) {
    if (trimmed.toUpperCase().startsWith(p)) {
      return trimmed.slice(p.length).trim();
    }
  }
  return trimmed;
}

function formatJamColon(jam: string | null | undefined): string {
  const raw = (jam ?? "").trim();
  if (!raw) return "--:--";
  return raw.replace(/\./g, ":");
}

function formatCompactSla(sla: string | null | undefined): string {
  const raw = (sla ?? "").trim();
  if (!raw) return "";
  return raw
    .replace(/^\d+\.\s*/, "")
    .replace(/>\s+/, ">")
    .replace(/<\s+/, "<");
}

function getCompactSlaClasses(sla: string | null | undefined): string {
  const raw = (sla ?? "").trim();
  if (raw.startsWith("7.")) return "bg-[#E31E24] text-white";
  if (raw.startsWith("6.")) return "bg-[#EF4444] text-white";
  if (raw.startsWith("5.") || raw.startsWith("4.")) {
    return "bg-amber-500 text-white";
  }
  if (raw.startsWith("3.") || raw.startsWith("2.")) {
    return "bg-sky-600 text-white";
  }
  if (raw.startsWith("1.")) return "bg-emerald-600 text-white";
  return "bg-slate-600 text-white";
}

interface TokoWorkspaceProps {
  session: TokoSession;
  initialDate: string;
}

export function TokoWorkspace({ session, initialDate }: TokoWorkspaceProps) {
  const [tanggal, setTanggal] = useState(initialDate);
  const [yesterdayTanggal, setYesterdayTanggal] = useState(() =>
    shiftWibDate(initialDate, -1)
  );
  const [showDatePicker, setShowDatePicker] = useState(false);
  const showSampaiTujuan = true;
  const [isOnline, setIsOnline] = useState(true);

  const [todayTickets, setTodayTickets] = useState<MonitoringTicket[]>([]);
  const [yesterdayTickets, setYesterdayTickets] = useState<MonitoringTicket[]>(
    []
  );
  const [latestAvailableDate, setLatestAvailableDate] = useState<string | null>(
    null
  );
  const [options, setOptions] = useState<DropdownOptionsMap>(EMPTY_OPTIONS);

  // Mode minimalis awal: Hari Ini terbuka bila ada data, Kemarin tertutup (dapat dibuka kapan saja)
  const [openToday, setOpenToday] = useState(true);
  const [openYesterday, setOpenYesterday] = useState(false);
  const [openCompletedToday, setOpenCompletedToday] = useState(false);
  const [openCompletedYesterday, setOpenCompletedYesterday] = useState(false);

  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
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

  // Draft lokal per order (diisi langsung dari dropdown di dalam box order)
  const [drafts, setDrafts] = useState<Record<number, OrderEditDraft>>({});
  const [openPickerId, setOpenPickerId] = useState<number | null>(null);
  const [copiedId, setCopiedId] = useState<number | null>(null);

  useEffect(() => {
    if (openPickerId === null) return;
    function handleOutside(e: MouseEvent) {
      const target = e.target as HTMLElement | null;
      if (!target?.closest("[data-order-picker]")) {
        setOpenPickerId(null);
      }
    }
    function handleEsc(e: KeyboardEvent) {
      if (e.key === "Escape") setOpenPickerId(null);
    }
    document.addEventListener("mousedown", handleOutside);
    document.addEventListener("keydown", handleEsc);
    return () => {
      document.removeEventListener("mousedown", handleOutside);
      document.removeEventListener("keydown", handleEsc);
    };
  }, [openPickerId]);

  const lastFocusRefreshRef = useRef<number>(0);
  const motorTouchedRef = useRef<boolean>(false);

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

  useEffect(() => {
    let active = true;
    Promise.resolve().then(() => {
      if (!active) return;
      const cached = readDeviceCache<DropdownOptionsMap>(
        TOKO_OPTIONS_CACHE_KEY,
        TOKO_OPTIONS_TTL_MS
      );
      if (cached) setOptions(cached);
    });
    fetch("/api/options")
      .then((res) => res.json())
      .then((data) => {
        if (active && data.ok && data.options) {
          setOptions(data.options);
          writeDeviceCache(TOKO_OPTIONS_CACHE_KEY, data.options);
        }
      })
      .catch(() => { });
    return () => {
      active = false;
    };
  }, []);

  const groupingOptions = useMemo(
    () => options.grouping.map((o) => o.label),
    [options.grouping]
  );

  const fetchTicketsData = useCallback(
    async (targetDate: string, includeSampaiTujuan: boolean) => {
      const params = new URLSearchParams({
        tanggal: targetDate,
        includeYesterday: "1",
        showSampaiTujuan: includeSampaiTujuan ? "1" : "0",
      });
      const res = await fetch(`/api/tickets?${params.toString()}`);
      const data = await res.json();
      if (!res.ok || !data.ok) {
        throw new Error(data.error || "Gagal memuat data shipment.");
      }
      return data as {
        yesterdayTanggal?: string;
        tickets?: MonitoringTicket[];
        yesterdayTickets?: MonitoringTicket[];
        latestAvailableDate?: string | null;
        hiddenSampaiTujuanCount?: number;
        yesterdayHiddenSampaiTujuanCount?: number;
      };
    },
    []
  );

  const applyTicketsPayload = useCallback(
    (data: {
      yesterdayTanggal?: string;
      tickets?: MonitoringTicket[];
      yesterdayTickets?: MonitoringTicket[];
      latestAvailableDate?: string | null;
      hiddenSampaiTujuanCount?: number;
      yesterdayHiddenSampaiTujuanCount?: number;
    }) => {
      const todayList = data.tickets ?? [];
      const yesterdayList = data.yesterdayTickets ?? [];
      if (data.yesterdayTanggal) {
        setYesterdayTanggal(data.yesterdayTanggal);
      }
      setTodayTickets(todayList);
      setYesterdayTickets(yesterdayList);
      setLatestAvailableDate(data.latestAvailableDate ?? null);
      setDrafts({});

      // Jika hari ini kosong tapi kemarin ada data, buka panel kemarin otomatis
      if (todayList.length === 0 && yesterdayList.length > 0) {
        setOpenToday(false);
        setOpenYesterday(true);
      } else {
        setOpenToday(todayList.length > 0);
      }

      const combined = [...todayList, ...yesterdayList];

      if (!motorTouchedRef.current) {
        const ticketWithMotor = combined.find((t) =>
          Boolean(t.kondisi_motor?.trim())
        );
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

      const firstWithPejabat = combined.find((t) =>
        Boolean(t.nama_pejabat?.trim())
      );
      if (firstWithPejabat?.nama_pejabat) {
        setNamaPejabat((prev) => prev || firstWithPejabat.nama_pejabat || "");
      }
      const firstWithPersonil = combined.find(
        (t) => typeof t.jumlah_personil === "number"
      );
      if (typeof firstWithPersonil?.jumlah_personil === "number") {
        setJumlahPersonil(
          (prev) => prev || String(firstWithPersonil.jumlah_personil)
        );
      }
    },
    []
  );

  const loadTickets = useCallback(
    async (targetDate: string, includeSampaiTujuan: boolean) => {
      const hasData = todayTickets.length > 0 || yesterdayTickets.length > 0;
      if (hasData) setRefreshing(true);
      else setLoading(true);
      setErrorMsg(null);
      try {
        const data = await fetchTicketsData(targetDate, includeSampaiTujuan);
        applyTicketsPayload(data);
        writeDeviceCache<TokoTicketsCachePayload>(
          getTokoCacheKey(session.kode_toko, targetDate, includeSampaiTujuan),
          {
            yesterdayTanggal: data.yesterdayTanggal,
            tickets: data.tickets,
            yesterdayTickets: data.yesterdayTickets,
            latestAvailableDate: data.latestAvailableDate,
            hiddenSampaiTujuanCount: data.hiddenSampaiTujuanCount,
            yesterdayHiddenSampaiTujuanCount:
              data.yesterdayHiddenSampaiTujuanCount,
          }
        );
      } catch (err) {
        setErrorMsg(
          err instanceof Error ? err.message : "Gagal memuat data shipment."
        );
      } finally {
        setLoading(false);
        setRefreshing(false);
      }
    },
    [
      fetchTicketsData,
      applyTicketsPayload,
      session.kode_toko,
      todayTickets.length,
      yesterdayTickets.length,
    ]
  );

  useEffect(() => {
    let active = true;
    const cacheKey = getTokoCacheKey(
      session.kode_toko,
      tanggal,
      showSampaiTujuan
    );
    let hasCached = false;

    Promise.resolve().then(() => {
      if (!active) return;
      const cached = readDeviceCache<TokoTicketsCachePayload>(
        cacheKey,
        TOKO_TICKETS_TTL_MS
      );
      if (cached) {
        hasCached = true;
        applyTicketsPayload(cached);
        setErrorMsg(null);
        setLoading(false);
        setRefreshing(true);
      }
    });

    fetchTicketsData(tanggal, showSampaiTujuan)
      .then((data) => {
        if (!active) return;
        applyTicketsPayload(data);
        setErrorMsg(null);
        writeDeviceCache<TokoTicketsCachePayload>(cacheKey, {
          yesterdayTanggal: data.yesterdayTanggal,
          tickets: data.tickets,
          yesterdayTickets: data.yesterdayTickets,
          latestAvailableDate: data.latestAvailableDate,
          hiddenSampaiTujuanCount: data.hiddenSampaiTujuanCount,
          yesterdayHiddenSampaiTujuanCount:
            data.yesterdayHiddenSampaiTujuanCount,
        });
      })
      .catch((err) => {
        if (!active) return;
        if (!hasCached) {
          setErrorMsg(
            err instanceof Error ? err.message : "Gagal memuat data shipment."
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
  }, [
    tanggal,
    showSampaiTujuan,
    session.kode_toko,
    fetchTicketsData,
    applyTicketsPayload,
  ]);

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

  function copyShipment(ticket: MonitoringTicket) {
    navigator.clipboard?.writeText(ticket.shipment).catch(() => { });
    setCopiedId(ticket.id);
    setTimeout(
      () => setCopiedId((cur) => (cur === ticket.id ? null : cur)),
      1500
    );
  }

  function updateOrderDraft(
    ticket: MonitoringTicket,
    patch: Partial<OrderEditDraft>
  ) {
    setDrafts((prev) => {
      const current = prev[ticket.id] ?? {
        category: ticket.grouping?.trim() ?? "",
        note: cleanNotePrefix(ticket.kendala),
      };
      const next: OrderEditDraft = { ...current, ...patch };
      if (!next.category.trim()) {
        const copy = { ...prev };
        delete copy[ticket.id];
        return copy;
      }
      return { ...prev, [ticket.id]: next };
    });
  }

  const allTickets = useMemo(
    () => [...todayTickets, ...yesterdayTickets],
    [todayTickets, yesterdayTickets]
  );

  // Order yang baru diisi / diubah di layar & siap dikirim
  const readyToSendTickets = useMemo(
    () =>
      allTickets.filter((t) => {
        const d = drafts[t.id];
        return Boolean(d && d.category.trim());
      }),
    [allTickets, drafts]
  );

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

    if (readyToSendTickets.length === 0) {
      setErrorMsg(
        "Pilih kategori alasan langsung di kotak order sebelum mengirim."
      );
      return;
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

    for (const ticket of readyToSendTickets) {
      const d = drafts[ticket.id];
      const cleanCategory = d.category.trim();
      const cleanNote = d.note.trim();

      const isAlreadyDelivered =
        cleanCategory === "Sudah Terkirim (Belum Update)" ||
        cleanCategory.toLowerCase().includes("sudah diterima") ||
        cleanCategory.toLowerCase().includes("sudah terkirim");

      const report = {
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
        updatedMap.set(`${u.tanggal}::${u.tipe}::${u.shipment}`, u);
      }

      const applyUpdate = (list: MonitoringTicket[]) =>
        list.map((row) => {
          const u = updatedMap.get(`${row.tanggal}::${row.tipe}::${row.shipment}`);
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

      const nextToday = applyUpdate(todayTickets);
      const nextYesterday = applyUpdate(yesterdayTickets);
      setTodayTickets(nextToday);
      setYesterdayTickets(nextYesterday);
      writeDeviceCache<TokoTicketsCachePayload>(
        getTokoCacheKey(session.kode_toko, tanggal, showSampaiTujuan),
        {
          yesterdayTanggal,
          tickets: nextToday,
          yesterdayTickets: nextYesterday,
          latestAvailableDate,
        }
      );

      const sentIds = new Set(readyToSendTickets.map((t) => t.id));
      setDrafts((prev) => {
        const next = { ...prev };
        for (const id of sentIds) {
          delete next[id];
        }
        return next;
      });

      showToast(
        `Sudah Dikirim! ${updatedRows.length} order masuk ke SistemSAPA.`
      );
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : "Gagal mengirim laporan."
      );
    } finally {
      setSaving(false);
    }
  }

  function getDayStats(list: MonitoringTicket[]) {
    let belum = 0;
    let sudahDiisi = 0;
    let sudahDikirim = 0;
    for (const t of list) {
      if (drafts[t.id]?.category.trim()) {
        sudahDiisi += 1;
      } else if (isTicketSent(t)) {
        sudahDikirim += 1;
      } else {
        belum += 1;
      }
    }
    return { total: list.length, belum, sudahDiisi, sudahDikirim };
  }

  function renderOrderCard(ticket: MonitoringTicket) {
    const localDraft = drafts[ticket.id];
    const sent = isTicketSent(ticket);
    const hasLocalFill = Boolean(localDraft?.category.trim());

    const activeCategory =
      localDraft?.category ?? ticket.grouping?.trim() ?? "";
    const activeNote =
      localDraft !== undefined
        ? localDraft.note
        : cleanNotePrefix(ticket.kendala);

    // Status: Dipilih | Selesai | Sudah Dikirim | Belum
    const done = isTicketDone(ticket.status);
    const badge = hasLocalFill
      ? {
          label: "Dipilih",
          classes: "text-[#00529B]",
        }
      : done
        ? {
            label: "Selesai",
            classes: "text-emerald-800",
          }
        : sent
          ? {
              label: "Sudah Dikirim",
              classes: "text-emerald-700",
            }
          : {
              label: "Belum",
              classes: "text-slate-800",
            };

    const hasCustomSavedCategory =
      Boolean(activeCategory) && !groupingOptions.includes(activeCategory);
    const allChoices = hasCustomSavedCategory
      ? [activeCategory, ...groupingOptions]
      : groupingOptions;
    const isPickerOpen = openPickerId === ticket.id;
    const compactSla = formatCompactSla(ticket.sla);
    const displayJam = formatJamColon(ticket.last_jam ?? ticket.jam);
    const jamTooltip =
      ticket.jam_history && ticket.jam_history.length > 0
        ? `Tarikan jam: ${ticket.jam_history.map(formatJamColon).join(", ")}`
        : `Tarikan jam ${displayJam}`;

    return (
      <div
        key={ticket.id}
        data-order-picker={ticket.id}
        className={`space-y-2 rounded-2xl border p-3 transition-colors ${
          hasLocalFill
            ? "border-[#00529B] bg-blue-50/35"
            : sent || done
              ? "border-emerald-200 bg-emerald-50/20"
              : "border-slate-300 bg-white"
        }`}
      >
        {/* Baris 1: No. Shipment di kiri • Jam Tarikan + SLA di kanan */}
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-1">
            <span className="truncate font-mono text-[14px] font-extrabold tracking-tight text-slate-900">
              {ticket.shipment}
            </span>
            <button
              type="button"
              onClick={() => copyShipment(ticket)}
              aria-label="Salin nomor shipment"
              className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded text-slate-400 hover:bg-slate-100 hover:text-slate-700"
            >
              {copiedId === ticket.id ? (
                <Check className="h-3.5 w-3.5 text-emerald-600" />
              ) : (
                <Copy className="h-3 w-3" />
              )}
            </button>
          </div>

          <div
            className="flex shrink-0 items-center gap-1.5"
            title={jamTooltip}
          >
            <span className="font-mono text-xs font-extrabold tabular-nums text-slate-900">
              {displayJam}
            </span>
            {compactSla ? (
              <span
                title={ticket.sla ?? undefined}
                className={`inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-extrabold whitespace-nowrap ${getCompactSlaClasses(
                  ticket.sla
                )}`}
              >
                {compactSla}
              </span>
            ) : null}
          </div>
        </div>

        {/* Baris 2: Nama Konsumen di kiri • Status di kanan */}
        <div className="flex items-center justify-between gap-2">
          <p className="min-w-0 truncate text-sm font-extrabold text-slate-900">
            {ticket.nama_konsumen || "-"}
          </p>
          <span
            className={`shrink-0 text-xs font-extrabold ${badge.classes}`}
          >
            {badge.label}
          </span>
        </div>

        {/* Baris 3: Tombol Pilihan Keterlambatan + Panel Pilihan Inline (Sesuai Sketsa) */}
        <div className="space-y-1.5 pt-0.5">
          <button
            type="button"
            onClick={() =>
              setOpenPickerId((prev) => (prev === ticket.id ? null : ticket.id))
            }
            aria-expanded={isPickerOpen}
            className={`min-h-[42px] w-full rounded-xl border px-3 py-2 text-center text-sm transition ${
              activeCategory
                ? "border-slate-300 bg-slate-200/80 font-extrabold text-slate-900 hover:bg-slate-200"
                : "border-slate-300 bg-slate-200/75 font-semibold italic text-slate-700 hover:bg-slate-200"
            }`}
          >
            {activeCategory
              ? `-- ${activeCategory} --`
              : "-- Pilih Alasan Keterlambatan --"}
          </button>

          {isPickerOpen && (
            <div className="space-y-1.5 rounded-xl border border-slate-300 bg-slate-200/95 p-2 shadow-md">
              {allChoices.length === 0 ? (
                <p className="py-2 text-center text-xs font-semibold text-slate-500">
                  Belum ada daftar alasan.
                </p>
              ) : (
                allChoices.map((label) => {
                  const selected = activeCategory === label;
                  return (
                    <button
                      key={label}
                      type="button"
                      onClick={() => {
                        updateOrderDraft(ticket, { category: label });
                        setOpenPickerId(null);
                      }}
                      className={`w-full rounded-lg border px-3 py-2.5 text-center text-sm font-bold transition active:scale-[0.99] ${
                        selected
                          ? "border-[#00529B] bg-[#DBEAFE] text-[#00529B]"
                          : "border-slate-300 bg-white text-slate-900 hover:bg-slate-50"
                      }`}
                    >
                      {label}
                    </button>
                  );
                })
              )}

              {activeCategory ? (
                <button
                  type="button"
                  onClick={() => {
                    updateOrderDraft(ticket, { category: "", note: "" });
                    setOpenPickerId(null);
                  }}
                  className="w-full rounded-lg py-1.5 text-center text-xs font-bold text-red-700 hover:bg-red-50"
                >
                  Kosongkan Pilihan
                </button>
              ) : null}
            </div>
          )}

          {(activeCategory || activeNote) && (
            <input
              type="text"
              value={activeNote}
              onChange={(e) =>
                updateOrderDraft(ticket, {
                  category: activeCategory,
                  note: e.target.value,
                })
              }
              placeholder="Catatan singkat (opsional)"
              maxLength={300}
              className="min-h-[38px] w-full rounded-xl border border-slate-200 bg-slate-50/80 px-3 text-xs text-slate-900 placeholder:text-slate-400 focus:border-[#00529B] focus:bg-white focus:outline-none"
            />
          )}
        </div>
      </div>
    );
  }

  function renderDayTicketList(
    list: MonitoringTicket[],
    showDone: boolean,
    onToggleDone: () => void
  ) {
    const isCompletedForToko = (t: MonitoringTicket) =>
      isTicketSent(t) || isTicketDone(t.status);
    const activeList = list.filter(
      (t) => !isCompletedForToko(t) || Boolean(drafts[t.id])
    );
    const doneList = list.filter(
      (t) => isCompletedForToko(t) && !drafts[t.id]
    );

    return (
      <div className="space-y-2.5 border-t border-slate-100 bg-slate-50/40 p-3">
        {activeList.length > 0 ? (
          activeList.map((ticket) => renderOrderCard(ticket))
        ) : doneList.length > 0 ? (
          <p className="rounded-xl border border-emerald-200 bg-emerald-50/70 px-3 py-2 text-center text-xs font-bold text-emerald-800">
            Semua order pada hari ini sudah dikirim / diselesaikan.
          </p>
        ) : null}

        {doneList.length > 0 && (
          <div className="rounded-xl border border-dashed border-emerald-300 bg-emerald-50/40">
            <button
              type="button"
              onClick={onToggleDone}
              className="flex w-full items-center justify-between gap-2 px-3 py-2.5 text-left text-xs font-extrabold text-emerald-900"
            >
              <span className="inline-flex items-center gap-1.5">
                {showDone ? (
                  <ChevronDown className="h-3.5 w-3.5 shrink-0" />
                ) : (
                  <ChevronRight className="h-3.5 w-3.5 shrink-0" />
                )}
                Sudah Dikirim / Selesai ({doneList.length} Order)
              </span>
              <span className="text-[11px] font-semibold text-emerald-700">
                {showDone ? "Minimize" : "Lihat"}
              </span>
            </button>
            {showDone && (
              <div className="space-y-2.5 border-t border-emerald-200/70 p-2.5">
                {doneList.map((ticket) => renderOrderCard(ticket))}
              </div>
            )}
          </div>
        )}
      </div>
    );
  }

  const todayStats = getDayStats(todayTickets);
  const yesterdayStats = getDayStats(yesterdayTickets);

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
            disabled={loading || refreshing}
            className="inline-flex min-h-[38px] items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3 py-1.5 text-xs font-bold text-slate-700 shadow-2xs active:bg-slate-50 disabled:opacity-60"
          >
            <RefreshCw
              className={`h-3.5 w-3.5 text-[#00529B] ${loading || refreshing ? "animate-spin" : ""}`}
            />
            <span>Refresh</span>
          </button>

          <span
            title={isOnline ? "Online" : "Offline"}
            className={`inline-flex min-h-[38px] items-center gap-1.5 rounded-xl border px-2.5 text-[11px] font-bold ${isOnline
              ? "border-emerald-200 bg-emerald-50 text-emerald-700"
              : "border-red-200 bg-red-50 text-red-700"
              }`}
          >
            <span
              className={`h-2 w-2 rounded-full ${isOnline ? "bg-emerald-500" : "bg-red-500"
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
        {/* Kartu 1: Petugas & Kondisi Motor */}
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
                    className={`min-h-[42px] rounded-xl border px-3 text-sm font-bold transition-all active:scale-[0.98] ${checked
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
                    className={`rounded-full border px-3 py-1.5 text-xs font-bold transition-colors ${kondisiMotorDetail === sub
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

        {/* Bagian Data Pesanan — Dipisah Per Hari (Hari Ini & Kemarin) dalam Mode Minimalis */}
        {loading ? (
          <div className="flex items-center justify-center gap-2 rounded-2xl border border-slate-200 bg-white py-10 text-xs font-semibold text-slate-500">
            <Loader2 className="h-4 w-4 animate-spin text-[#00529B]" />
            <span>Memuat data pesanan...</span>
          </div>
        ) : todayTickets.length === 0 && yesterdayTickets.length === 0 ? (
          <div className="rounded-2xl border border-dashed border-slate-200 bg-white px-4 py-7 text-center">
            <p className="text-sm font-bold text-slate-700">
              Tidak ada order pending hari ini &amp; kemarin
            </p>
            <p className="mt-0.5 text-xs text-slate-500">
              Data pada {tanggal} sudah bersih atau belum diupload tim HO.
            </p>
            {latestAvailableDate && (
              <button
                type="button"
                onClick={() => {
                  setLoading(true);
                  setErrorMsg(null);
                  setTanggal(latestAvailableDate);
                }}
                className="mt-3 inline-flex items-center gap-1.5 rounded-xl bg-slate-50 px-3.5 py-2 text-xs font-bold text-[#00529B] ring-1 ring-slate-200 active:bg-slate-100"
              >
                <Calendar className="h-3.5 w-3.5" />
                <span>Cek Data Terakhir ({latestAvailableDate})</span>
              </button>
            )}
          </div>
        ) : (
          <div className="space-y-3">
            {/* Panel 1: Pesanan Hari Ini */}
            {todayTickets.length > 0 && (
              <section className="overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-2xs">
                <button
                  type="button"
                  onClick={() => setOpenToday((v) => !v)}
                  className="flex w-full items-center justify-between gap-2 px-3.5 py-3 text-left transition-colors hover:bg-slate-50"
                >
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      {openToday ? (
                        <ChevronDown className="h-4 w-4 shrink-0 text-[#00529B]" />
                      ) : (
                        <ChevronRight className="h-4 w-4 shrink-0 text-slate-400" />
                      )}
                      <span className="text-sm font-extrabold text-slate-900">
                        Hari Ini
                      </span>
                      <span className="rounded-md bg-slate-100 px-1.5 py-0.5 text-[11px] font-bold text-slate-600">
                        {todayStats.total} Order
                      </span>
                    </div>
                    <p className="mt-0.5 pl-6 text-[11px] text-slate-500">
                      {formatWibLongDate(tanggal)}
                    </p>
                  </div>

                  <div className="flex shrink-0 items-center gap-1 text-[11px] font-bold">
                    {todayStats.belum > 0 && (
                      <span className="rounded-full bg-amber-100 px-2 py-0.5 text-amber-800">
                        {todayStats.belum} Belum
                      </span>
                    )}
                    {todayStats.sudahDiisi > 0 && (
                      <span className="rounded-full bg-blue-100 px-2 py-0.5 text-[#00529B]">
                        {todayStats.sudahDiisi} Diisi
                      </span>
                    )}
                    {todayStats.belum === 0 && todayStats.sudahDiisi === 0 && (
                      <span className="rounded-full bg-emerald-100 px-2 py-0.5 text-emerald-800">
                        Dikirim
                      </span>
                    )}
                  </div>
                </button>

                {openToday &&
                  renderDayTicketList(
                    todayTickets,
                    openCompletedToday,
                    () => setOpenCompletedToday((v) => !v)
                  )}
              </section>
            )}

            {/* Panel 2: Pesanan Kemarin (Mode Minimalis Awal — Bisa Diklik Buka) */}
            {yesterdayTickets.length > 0 && (
              <section className="overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-2xs">
                <button
                  type="button"
                  onClick={() => setOpenYesterday((v) => !v)}
                  className="flex w-full items-center justify-between gap-2 px-3.5 py-3 text-left transition-colors hover:bg-slate-50"
                >
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      {openYesterday ? (
                        <ChevronDown className="h-4 w-4 shrink-0 text-[#00529B]" />
                      ) : (
                        <ChevronRight className="h-4 w-4 shrink-0 text-slate-400" />
                      )}
                      <span className="text-sm font-extrabold text-slate-900">
                        Kemarin
                      </span>
                      <span className="rounded-md bg-slate-100 px-1.5 py-0.5 text-[11px] font-bold text-slate-600">
                        {yesterdayStats.total} Order
                      </span>
                    </div>
                    <p className="mt-0.5 pl-6 text-[11px] text-slate-500">
                      {formatWibLongDate(yesterdayTanggal)}
                    </p>
                  </div>

                  <div className="flex shrink-0 items-center gap-1 text-[11px] font-bold">
                    {yesterdayStats.belum > 0 && (
                      <span className="rounded-full bg-amber-100 px-2 py-0.5 text-amber-800">
                        {yesterdayStats.belum} Belum
                      </span>
                    )}
                    {yesterdayStats.sudahDiisi > 0 && (
                      <span className="rounded-full bg-blue-100 px-2 py-0.5 text-[#00529B]">
                        {yesterdayStats.sudahDiisi} Diisi
                      </span>
                    )}
                    {yesterdayStats.belum === 0 &&
                      yesterdayStats.sudahDiisi === 0 && (
                        <span className="rounded-full bg-emerald-100 px-2 py-0.5 text-emerald-800">
                          Dikirim
                        </span>
                      )}
                  </div>
                </button>

                {openYesterday &&
                  renderDayTicketList(
                    yesterdayTickets,
                    openCompletedYesterday,
                    () => setOpenCompletedYesterday((v) => !v)
                  )}
              </section>
            )}
          </div>
        )}

        {errorMsg && (
          <div className="flex items-start gap-2 rounded-2xl border border-red-200 bg-red-50 px-3.5 py-3 text-xs font-bold text-red-700">
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
            <span>{errorMsg}</span>
          </div>
        )}
      </form>

      {/* Sticky Bottom Bar Khusus HP */}
      <div className="fixed inset-x-0 bottom-0 z-30 border-t border-slate-200 bg-white/95 px-3.5 py-3 backdrop-blur-sm">
        <div className="mx-auto max-w-lg">
          <button
            type="submit"
            form="toko-report-form"
            disabled={saving || loading || readyToSendTickets.length === 0}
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
                : readyToSendTickets.length === 0
                  ? "Pilih Alasan pada Order di Atas"
                  : `Kirim Laporan (${readyToSendTickets.length} Order)`}
            </span>
          </button>
        </div>
      </div>
    </div>
  );
}
