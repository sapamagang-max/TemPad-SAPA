"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  Calendar,
  Check,
  CheckCircle2,
  ChevronDown,
  Copy,
  Edit3,
  Loader2,
  Minus,
  Plus,
  RefreshCw,
  Search,
  Send,
  UserCheck,
  X,
} from "lucide-react";
import type {
  DropdownOptionsMap,
  MonitoringTicket,
  TokoSession,
} from "@/types/database";
import { formatWibLongDate, shiftWibDate } from "@/lib/date";
import { readDeviceCache, writeDeviceCache } from "@/lib/device-cache";
import { isTicketDone } from "@/lib/utils";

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

  // Mobile-first navigation: 1 day tab active at a time + active/done pill
  const [activeDay, setActiveDay] = useState<"TODAY" | "YESTERDAY">("TODAY");
  const [orderTab, setOrderTab] = useState<"PENDING" | "DONE">("PENDING");
  const [searchQuery, setSearchQuery] = useState("");

  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [toastMsg, setToastMsg] = useState<string | null>(null);

  // Info petugas & kondisi motor (collapsible jika sudah terisi)
  const [namaPejabat, setNamaPejabat] = useState("");
  const [jumlahPersonil, setJumlahPersonil] = useState("");
  const [motorMode, setMotorMode] = useState<"BAIK" | "RUSAK">("BAIK");
  const [kondisiMotorDetail, setKondisiMotorDetail] = useState(
    "Motor Rusak / Bengkel"
  );
  const [editingProfile, setEditingProfile] = useState(true);

  // Draft lokal per order & bottom-sheet reason picker
  const [drafts, setDrafts] = useState<Record<number, OrderEditDraft>>({});
  const [pickerTicket, setPickerTicket] = useState<MonitoringTicket | null>(
    null
  );
  const [pickerSearch, setPickerSearch] = useState("");
  const [copiedId, setCopiedId] = useState<number | null>(null);

  const lastFocusRefreshRef = useRef<number>(0);
  const motorTouchedRef = useRef<boolean>(false);
  const profileCollapsedInitRef = useRef<boolean>(false);

  // Close bottom sheet on Escape & lock scroll while open
  useEffect(() => {
    if (!pickerTicket) return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    function handleEsc(e: KeyboardEvent) {
      if (e.key === "Escape") setPickerTicket(null);
    }
    document.addEventListener("keydown", handleEsc);
    return () => {
      document.body.style.overflow = prevOverflow;
      document.removeEventListener("keydown", handleEsc);
    };
  }, [pickerTicket]);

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
        const savedName = window.localStorage.getItem(REPORTER_STORAGE_KEY) || "";
        const savedPersonil =
          window.localStorage.getItem(PERSONIL_STORAGE_KEY) || "";
        const resolvedName = savedName || session.actor_name || "";
        if (resolvedName) setNamaPejabat(resolvedName);
        if (savedPersonil) setJumlahPersonil(savedPersonil);
        if (resolvedName.trim() && savedPersonil.trim()) {
          setEditingProfile(false);
          profileCollapsedInitRef.current = true;
        }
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
      .catch(() => {});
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
      return data as TokoTicketsCachePayload;
    },
    []
  );

  const applyTicketsPayload = useCallback((data: TokoTicketsCachePayload) => {
    const todayList = data.tickets ?? [];
    const yesterdayList = data.yesterdayTickets ?? [];
    if (data.yesterdayTanggal) {
      setYesterdayTanggal(data.yesterdayTanggal);
    }
    setTodayTickets(todayList);
    setYesterdayTickets(yesterdayList);
    setLatestAvailableDate(data.latestAvailableDate ?? null);
    setDrafts({});

    if (todayList.length === 0 && yesterdayList.length > 0) {
      setActiveDay("YESTERDAY");
    } else if (todayList.length > 0) {
      setActiveDay("TODAY");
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
    const firstWithPersonil = combined.find(
      (t) => typeof t.jumlah_personil === "number"
    );

    if (firstWithPejabat?.nama_pejabat) {
      setNamaPejabat((prev) => prev || firstWithPejabat.nama_pejabat || "");
    }
    if (typeof firstWithPersonil?.jumlah_personil === "number") {
      setJumlahPersonil(
        (prev) => prev || String(firstWithPersonil.jumlah_personil)
      );
    }
    if (
      !profileCollapsedInitRef.current &&
      firstWithPejabat?.nama_pejabat &&
      typeof firstWithPersonil?.jumlah_personil === "number"
    ) {
      setEditingProfile(false);
      profileCollapsedInitRef.current = true;
    }
  }, []);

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
    }, 3200);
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

  function stepPersonil(delta: number) {
    const cur = Number(jumlahPersonil || "0");
    const next = Math.max(0, Math.min(99, (Number.isNaN(cur) ? 0 : cur) + delta));
    handlePersonilChange(String(next));
  }

  function copyShipment(ticket: MonitoringTicket) {
    navigator.clipboard?.writeText(ticket.shipment).catch(() => {});
    setCopiedId(ticket.id);
    setTimeout(
      () => setCopiedId((cur) => (cur === ticket.id ? null : cur)),
      1400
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
      setEditingProfile(true);
      setErrorMsg("Isi Nama COS / Pelapor terlebih dahulu.");
      return;
    }

    const parsedPersonil = Number(jumlahPersonil.trim());
    if (
      jumlahPersonil.trim() === "" ||
      !Number.isInteger(parsedPersonil) ||
      parsedPersonil < 0 ||
      parsedPersonil > 99
    ) {
      setEditingProfile(true);
      setErrorMsg("Isi Jumlah Personil dengan angka 0–99.");
      return;
    }

    if (readyToSendTickets.length === 0) {
      setErrorMsg("Pilih alasan pada minimal 1 order sebelum mengirim.");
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
      setEditingProfile(false);

      showToast(`Terkirim! ${updatedRows.length} order masuk ke SistemSAPA.`);
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : "Gagal mengirim laporan."
      );
    } finally {
      setSaving(false);
    }
  }

  const activeDayTickets =
    activeDay === "TODAY" ? todayTickets : yesterdayTickets;

  const isCompletedForToko = useCallback(
    (t: MonitoringTicket) => isTicketSent(t) || isTicketDone(t.status),
    []
  );

  const pendingList = useMemo(
    () =>
      activeDayTickets.filter(
        (t) => !isCompletedForToko(t) || Boolean(drafts[t.id])
      ),
    [activeDayTickets, isCompletedForToko, drafts]
  );

  const doneList = useMemo(
    () =>
      activeDayTickets.filter(
        (t) => isCompletedForToko(t) && !drafts[t.id]
      ),
    [activeDayTickets, isCompletedForToko, drafts]
  );

  const visibleList = useMemo(() => {
    const source = orderTab === "PENDING" ? pendingList : doneList;
    const q = searchQuery.trim().toLowerCase();
    if (!q) return source;
    return source.filter((t) =>
      `${t.shipment} ${t.nama_konsumen ?? ""} ${t.grouping ?? ""}`
        .toLowerCase()
        .includes(q)
    );
  }, [orderTab, pendingList, doneList, searchQuery]);

  const todayPendingCount = useMemo(
    () => todayTickets.filter((t) => !isCompletedForToko(t)).length,
    [todayTickets, isCompletedForToko]
  );
  const yesterdayPendingCount = useMemo(
    () => yesterdayTickets.filter((t) => !isCompletedForToko(t)).length,
    [yesterdayTickets, isCompletedForToko]
  );

  const profileComplete = Boolean(
    namaPejabat.trim() && jumlahPersonil.trim() !== ""
  );

  const pickerChoices = useMemo(() => {
    if (!pickerTicket) return [];
    const draft = drafts[pickerTicket.id];
    const currentCat = draft?.category ?? pickerTicket.grouping?.trim() ?? "";
    const base =
      currentCat && !groupingOptions.includes(currentCat)
        ? [currentCat, ...groupingOptions]
        : groupingOptions;
    const q = pickerSearch.trim().toLowerCase();
    if (!q) return base;
    return base.filter((c) => c.toLowerCase().includes(q));
  }, [pickerTicket, drafts, groupingOptions, pickerSearch]);

  function openReasonSheet(ticket: MonitoringTicket) {
    setPickerSearch("");
    setPickerTicket(ticket);
  }

  return (
    <div className="space-y-3">
      {/* Toast Sukses Mobile */}
      {toastMsg && (
        <div
          role="status"
          className="fixed bottom-24 left-3.5 right-3.5 z-50 mx-auto flex max-w-md items-center gap-2 rounded-2xl bg-[#107C41] px-4 py-3 text-sm font-bold text-white shadow-lg"
        >
          <CheckCircle2 className="h-4.5 w-4.5 shrink-0" aria-hidden="true" />
          <span>{toastMsg}</span>
        </div>
      )}

      {/* Bar Kontrol Tanggal & Refresh (1 baris tipis) */}
      <div className="flex items-center justify-between gap-2">
        <button
          type="button"
          onClick={() => setShowDatePicker((v) => !v)}
          className="inline-flex min-h-[38px] min-w-0 items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3 py-1.5 text-xs font-bold text-slate-700 shadow-2xs active:bg-slate-50"
        >
          <Calendar className="h-3.5 w-3.5 shrink-0 text-[#00529B]" aria-hidden="true" />
          <span className="truncate">{formatWibLongDate(tanggal)}</span>
        </button>

        <div className="flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            onClick={() => loadTickets(tanggal, showSampaiTujuan)}
            disabled={loading || refreshing}
            aria-label="Muat ulang pesanan"
            className="inline-flex min-h-[38px] items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3 py-1.5 text-xs font-bold text-slate-700 shadow-2xs active:bg-slate-50 disabled:opacity-60"
          >
            <RefreshCw
              className={`h-3.5 w-3.5 text-[#00529B] ${loading || refreshing ? "animate-spin" : ""}`}
              aria-hidden="true"
            />
            <span>Refresh</span>
          </button>

          <span
            title={isOnline ? "Online" : "Offline"}
            aria-label={isOnline ? "Status koneksi online" : "Status koneksi offline"}
            className={`inline-flex h-[38px] w-[38px] items-center justify-center rounded-xl border ${
              isOnline
                ? "border-emerald-200 bg-emerald-50"
                : "border-red-200 bg-red-50"
            }`}
          >
            <span
              className={`h-2.5 w-2.5 rounded-full ${
                isOnline ? "bg-emerald-500" : "bg-red-500"
              }`}
            />
          </span>
        </div>
      </div>

      {showDatePicker && (
        <div className="flex items-center gap-2 rounded-2xl border border-slate-200 bg-white p-3 shadow-xs">
          <Calendar className="h-4 w-4 text-[#00529B]" aria-hidden="true" />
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
        {/* Info Pelapor & Motor — Ringkas 1 baris saat sudah diisi */}
        {!editingProfile && profileComplete ? (
          <div className="flex items-center justify-between gap-2 rounded-2xl border border-slate-200 bg-white px-3.5 py-2.5 shadow-2xs">
            <div className="flex min-w-0 items-center gap-2.5">
              <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-blue-50 text-[#00529B]">
                <UserCheck className="h-4 w-4" aria-hidden="true" />
              </div>
              <div className="min-w-0">
                <p className="truncate text-xs font-extrabold text-slate-900">
                  {namaPejabat} • {jumlahPersonil} Personil
                </p>
                <p
                  className={`truncate text-[11px] font-semibold ${
                    motorMode === "BAIK" ? "text-emerald-700" : "text-red-600"
                  }`}
                >
                  {motorMode === "BAIK"
                    ? "Motor Baik / Ready"
                    : kondisiMotorDetail}
                </p>
              </div>
            </div>

            <button
              type="button"
              onClick={() => setEditingProfile(true)}
              className="inline-flex h-8 shrink-0 items-center gap-1 rounded-lg border border-slate-200 bg-slate-50 px-2.5 text-xs font-bold text-slate-700 active:bg-slate-100"
            >
              <Edit3 className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Ubah</span>
            </button>
          </div>
        ) : (
          <section className="space-y-3 rounded-2xl border border-slate-200 bg-white p-3.5 shadow-2xs">
            <div className="flex items-center justify-between">
              <p className="text-xs font-extrabold uppercase tracking-wide text-slate-500">
                Info Petugas &amp; Motor
              </p>
              {profileComplete && (
                <button
                  type="button"
                  onClick={() => setEditingProfile(false)}
                  className="rounded-lg bg-blue-50 px-2.5 py-1 text-xs font-bold text-[#00529B]"
                >
                  Ringkas
                </button>
              )}
            </div>

            <div className="grid grid-cols-12 gap-2.5">
              <div className="col-span-7">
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
                  className="mt-1 min-h-[44px] w-full rounded-xl border border-slate-300 bg-white px-3 text-sm font-semibold text-slate-900 placeholder:font-normal placeholder:text-slate-400 focus:border-[#00529B] focus:outline-none focus:ring-2 focus:ring-[#00529B]/15"
                />
              </div>

              <div className="col-span-5">
                <label
                  htmlFor="toko-personil-count"
                  className="block text-xs font-bold text-slate-600"
                >
                  Personil <span className="text-red-500">*</span>
                </label>
                <div className="mt-1 flex min-h-[44px] items-center overflow-hidden rounded-xl border border-slate-300 bg-white">
                  <button
                    type="button"
                    onClick={() => stepPersonil(-1)}
                    aria-label="Kurangi personil"
                    className="flex h-[42px] w-10 shrink-0 items-center justify-center text-slate-600 hover:bg-slate-100 active:bg-slate-200"
                  >
                    <Minus className="h-4 w-4" aria-hidden="true" />
                  </button>
                  <input
                    id="toko-personil-count"
                    type="number"
                    inputMode="numeric"
                    min={0}
                    max={99}
                    value={jumlahPersonil}
                    onChange={(e) => handlePersonilChange(e.target.value)}
                    placeholder="3"
                    className="min-w-0 flex-1 bg-transparent text-center text-sm font-extrabold text-slate-900 focus:outline-none"
                  />
                  <button
                    type="button"
                    onClick={() => stepPersonil(1)}
                    aria-label="Tambah personil"
                    className="flex h-[42px] w-10 shrink-0 items-center justify-center text-slate-600 hover:bg-slate-100 active:bg-slate-200"
                  >
                    <Plus className="h-4 w-4" aria-hidden="true" />
                  </button>
                </div>
              </div>
            </div>

            <div>
              <p className="text-xs font-bold text-slate-600">
                Kondisi Motor <span className="text-red-500">*</span>
              </p>
              <div className="mt-1.5 grid grid-cols-2 gap-2">
                {(
                  [
                    { id: "BAIK", label: "Motor Baik" },
                    { id: "RUSAK", label: "Motor Rusak" },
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
                      className={`min-h-[44px] rounded-xl border px-3 text-sm font-bold transition active:scale-[0.98] ${
                        checked
                          ? opt.id === "BAIK"
                            ? "border-[#107C41] bg-emerald-50 text-[#107C41] ring-1 ring-[#107C41]/25"
                            : "border-red-600 bg-red-50 text-red-700 ring-1 ring-red-600/25"
                          : "border-slate-200 bg-slate-50 text-slate-600"
                      }`}
                    >
                      {checked ? (opt.id === "BAIK" ? "✓ " : "⚠ ") : ""}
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
                      className={`min-h-[34px] rounded-full border px-3 text-xs font-bold transition-colors ${
                        kondisiMotorDetail === sub
                          ? "border-red-600 bg-red-600 text-white"
                          : "border-slate-200 bg-slate-50 text-slate-600"
                      }`}
                    >
                      {sub}
                    </button>
                  ))}
                </div>
              )}
            </div>
          </section>
        )}

        {/* Segmented Day Switcher (Hari Ini / Kemarin) */}
        <div className="grid grid-cols-2 gap-1.5 rounded-2xl border border-slate-200 bg-white p-1.5 shadow-2xs">
          <button
            type="button"
            onClick={() => {
              setActiveDay("TODAY");
              setOrderTab("PENDING");
            }}
            className={`flex min-h-[42px] items-center justify-center gap-1.5 rounded-xl px-3 text-xs font-extrabold transition ${
              activeDay === "TODAY"
                ? "bg-[#00529B] text-white shadow-2xs"
                : "text-slate-600 hover:bg-slate-50"
            }`}
          >
            <span>Hari Ini</span>
            <span
              className={`rounded-full px-1.5 py-0.5 text-[11px] font-extrabold ${
                activeDay === "TODAY"
                  ? "bg-white/20 text-white"
                  : todayPendingCount > 0
                    ? "bg-amber-100 text-amber-800"
                    : "bg-slate-100 text-slate-500"
              }`}
            >
              {todayTickets.length}
            </span>
          </button>

          <button
            type="button"
            onClick={() => {
              setActiveDay("YESTERDAY");
              setOrderTab("PENDING");
            }}
            className={`flex min-h-[42px] items-center justify-center gap-1.5 rounded-xl px-3 text-xs font-extrabold transition ${
              activeDay === "YESTERDAY"
                ? "bg-[#00529B] text-white shadow-2xs"
                : "text-slate-600 hover:bg-slate-50"
            }`}
          >
            <span>Kemarin</span>
            <span
              className={`rounded-full px-1.5 py-0.5 text-[11px] font-extrabold ${
                activeDay === "YESTERDAY"
                  ? "bg-white/20 text-white"
                  : yesterdayPendingCount > 0
                    ? "bg-amber-100 text-amber-800"
                    : "bg-slate-100 text-slate-500"
              }`}
            >
              {yesterdayTickets.length}
            </span>
          </button>
        </div>

        {/* Sub-filter Belum vs Terkirim + Cari cepat */}
        {!loading && activeDayTickets.length > 0 && (
          <div className="flex items-center gap-2">
            <div className="flex shrink-0 items-center gap-1 rounded-xl border border-slate-200 bg-white p-1">
              <button
                type="button"
                onClick={() => setOrderTab("PENDING")}
                className={`min-h-[34px] rounded-lg px-2.5 text-xs font-bold transition ${
                  orderTab === "PENDING"
                    ? "bg-amber-100 text-amber-900"
                    : "text-slate-500"
                }`}
              >
                Perlu Diisi ({pendingList.length})
              </button>
              <button
                type="button"
                onClick={() => setOrderTab("DONE")}
                className={`min-h-[34px] rounded-lg px-2.5 text-xs font-bold transition ${
                  orderTab === "DONE"
                    ? "bg-emerald-100 text-emerald-900"
                    : "text-slate-500"
                }`}
              >
                Terkirim ({doneList.length})
              </button>
            </div>

            {activeDayTickets.length > 4 && (
              <div className="relative min-w-0 flex-1">
                <Search
                  className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400"
                  aria-hidden="true"
                />
                <input
                  type="text"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Cari shipment..."
                  aria-label="Cari shipment atau konsumen"
                  className="min-h-[42px] w-full rounded-xl border border-slate-200 bg-white pl-8 pr-2.5 text-xs font-semibold text-slate-900 placeholder:font-normal placeholder:text-slate-400 focus:border-[#00529B] focus:outline-none"
                />
              </div>
            )}
          </div>
        )}

        {/* Daftar Pesanan */}
        {loading ? (
          <div className="flex items-center justify-center gap-2 rounded-2xl border border-slate-200 bg-white py-12 text-xs font-semibold text-slate-500">
            <Loader2 className="h-4 w-4 animate-spin text-[#00529B]" aria-hidden="true" />
            <span>Memuat data pesanan...</span>
          </div>
        ) : activeDayTickets.length === 0 ? (
          <div className="rounded-2xl border border-dashed border-slate-300 bg-white px-4 py-8 text-center">
            <p className="text-sm font-bold text-slate-800">
              Tidak ada order pending{" "}
              {activeDay === "TODAY"
                ? `(${formatWibLongDate(tanggal)})`
                : `(${formatWibLongDate(yesterdayTanggal)})`}
            </p>
            <p className="mt-1 text-xs text-slate-500">
              Semua pesanan sudah bersih atau belum ditarik oleh tim HO.
            </p>
            {latestAvailableDate && latestAvailableDate !== tanggal && (
              <button
                type="button"
                onClick={() => {
                  setLoading(true);
                  setErrorMsg(null);
                  setTanggal(latestAvailableDate);
                }}
                className="mt-3 inline-flex min-h-[40px] items-center gap-1.5 rounded-xl bg-blue-50 px-3.5 py-2 text-xs font-bold text-[#00529B]"
              >
                <Calendar className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Cek Tanggal Terakhir ({latestAvailableDate})</span>
              </button>
            )}
          </div>
        ) : visibleList.length === 0 ? (
          <div className="rounded-2xl border border-emerald-200 bg-emerald-50/60 px-4 py-7 text-center">
            <CheckCircle2
              className="mx-auto h-7 w-7 text-[#107C41]"
              aria-hidden="true"
            />
            <p className="mt-2 text-sm font-bold text-emerald-900">
              {orderTab === "PENDING"
                ? "Semua order sudah diisi!"
                : "Belum ada order yang terkirim."}
            </p>
            {orderTab === "PENDING" && doneList.length > 0 && (
              <button
                type="button"
                onClick={() => setOrderTab("DONE")}
                className="mt-2.5 inline-flex min-h-[38px] items-center rounded-xl bg-white px-3.5 text-xs font-bold text-emerald-800 ring-1 ring-emerald-200"
              >
                Lihat {doneList.length} Order Terkirim
              </button>
            )}
          </div>
        ) : (
          <div className="space-y-2.5">
            {visibleList.map((ticket) => {
              const localDraft = drafts[ticket.id];
              const sent = isTicketSent(ticket);
              const done = isTicketDone(ticket.status);
              const hasLocalFill = Boolean(localDraft?.category.trim());

              const activeCategory =
                localDraft?.category ?? ticket.grouping?.trim() ?? "";
              const activeNote =
                localDraft !== undefined
                  ? localDraft.note
                  : cleanNotePrefix(ticket.kendala);

              const statusPill = hasLocalFill
                ? { label: "Siap Kirim", cls: "bg-blue-100 text-[#00529B]" }
                : done
                  ? { label: "Selesai", cls: "bg-emerald-100 text-emerald-800" }
                  : sent
                    ? { label: "Terkirim", cls: "bg-emerald-50 text-emerald-700" }
                    : { label: "Belum", cls: "bg-amber-100 text-amber-800" };

              const compactSla = formatCompactSla(ticket.sla);
              const displayJam = formatJamColon(ticket.last_jam ?? ticket.jam);

              return (
                <article
                  key={ticket.id}
                  className={`space-y-2.5 rounded-2xl border p-3.5 shadow-2xs transition-colors ${
                    hasLocalFill
                      ? "border-[#00529B] bg-blue-50/30"
                      : sent || done
                        ? "border-emerald-200 bg-white"
                        : "border-slate-200 bg-white"
                  }`}
                >
                  {/* Row 1: Shipment + Copy | Jam + SLA */}
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => copyShipment(ticket)}
                        aria-label={`Salin shipment ${ticket.shipment}`}
                        className="inline-flex min-w-0 items-center gap-1 rounded-lg py-0.5 text-left active:opacity-70"
                      >
                        <span className="truncate font-mono text-sm font-extrabold tracking-tight text-slate-900">
                          {ticket.shipment}
                        </span>
                        {copiedId === ticket.id ? (
                          <Check className="h-3.5 w-3.5 shrink-0 text-emerald-600" aria-hidden="true" />
                        ) : (
                          <Copy className="h-3.5 w-3.5 shrink-0 text-slate-400" aria-hidden="true" />
                        )}
                      </button>
                      <span className="shrink-0 rounded bg-slate-100 px-1.5 py-0.5 text-[10px] font-bold text-slate-600">
                        {ticket.tipe}
                      </span>
                    </div>

                    <div className="flex shrink-0 items-center gap-1.5">
                      <span className="font-mono text-xs font-bold tabular-nums text-slate-600">
                        {displayJam}
                      </span>
                      {compactSla && (
                        <span
                          className={`inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-extrabold whitespace-nowrap ${getCompactSlaClasses(
                            ticket.sla
                          )}`}
                        >
                          {compactSla}
                        </span>
                      )}
                    </div>
                  </div>

                  {/* Row 2: Nama Konsumen + Status Pill */}
                  <div className="flex items-center justify-between gap-2">
                    <p className="min-w-0 truncate text-sm font-bold text-slate-800">
                      {ticket.nama_konsumen || "-"}
                    </p>
                    <span
                      className={`shrink-0 rounded-full px-2 py-0.5 text-[11px] font-extrabold ${statusPill.cls}`}
                    >
                      {statusPill.label}
                    </span>
                  </div>

                  {/* Row 3: Thumb-friendly Reason Selector Button */}
                  <button
                    type="button"
                    onClick={() => openReasonSheet(ticket)}
                    className={`flex min-h-[46px] w-full items-center justify-between gap-2 rounded-xl border px-3.5 py-2 text-left text-sm transition active:scale-[0.99] ${
                      activeCategory
                        ? "border-[#00529B]/40 bg-[#00529B]/[0.06] font-bold text-slate-900"
                        : "border-slate-300 bg-slate-50 font-semibold text-slate-500"
                    }`}
                  >
                    <span className="truncate">
                      {activeCategory || "Pilih alasan keterlambatan..."}
                    </span>
                    <ChevronDown
                      className="h-4 w-4 shrink-0 text-slate-400"
                      aria-hidden="true"
                    />
                  </button>

                  {/* Optional Note */}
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
                      placeholder="Catatan singkat (opsional)..."
                      maxLength={300}
                      className="min-h-[42px] w-full rounded-xl border border-slate-200 bg-slate-50/70 px-3 text-xs font-medium text-slate-900 placeholder:text-slate-400 focus:border-[#00529B] focus:bg-white focus:outline-none"
                    />
                  )}
                </article>
              );
            })}
          </div>
        )}

        {errorMsg && (
          <div
            role="alert"
            className="flex items-start gap-2 rounded-2xl border border-red-200 bg-red-50 px-3.5 py-3 text-xs font-bold text-red-700"
          >
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
            <span>{errorMsg}</span>
          </div>
        )}
      </form>

      {/* Bottom Sheet Pemilih Alasan (Ramah Jempol HP) */}
      {pickerTicket && (
        <div
          className="fixed inset-0 z-50 flex items-end justify-center bg-slate-950/45 backdrop-blur-[1px] sm:items-center"
          onClick={() => setPickerTicket(null)}
          role="dialog"
          aria-modal="true"
          aria-label="Pilih Alasan Keterlambatan"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="flex max-h-[82dvh] w-full max-w-lg flex-col overflow-hidden rounded-t-3xl bg-white shadow-2xl sm:rounded-2xl"
          >
            {/* Drag Handle & Header */}
            <div className="border-b border-slate-100 px-4 pt-2.5 pb-3">
              <div className="mx-auto mb-2.5 h-1 w-10 rounded-full bg-slate-300 sm:hidden" />
              <div className="flex items-center justify-between gap-2">
                <div className="min-w-0">
                  <p className="text-sm font-extrabold text-slate-900">
                    Pilih Alasan Keterlambatan
                  </p>
                  <p className="truncate font-mono text-xs text-slate-500">
                    {pickerTicket.shipment} • {pickerTicket.nama_konsumen || "-"}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setPickerTicket(null)}
                  aria-label="Tutup pilihan alasan"
                  className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-slate-100 text-slate-600 active:bg-slate-200"
                >
                  <X className="h-4.5 w-4.5" aria-hidden="true" />
                </button>
              </div>

              {groupingOptions.length > 6 && (
                <div className="relative mt-2.5">
                  <Search
                    className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400"
                    aria-hidden="true"
                  />
                  <input
                    type="text"
                    value={pickerSearch}
                    onChange={(e) => setPickerSearch(e.target.value)}
                    placeholder="Cari alasan..."
                    className="min-h-[42px] w-full rounded-xl border border-slate-200 bg-slate-50 pl-9 pr-3 text-sm font-medium text-slate-900 focus:border-[#00529B] focus:bg-white focus:outline-none"
                  />
                </div>
              )}
            </div>

            {/* Pilihan Daftar */}
            <div className="flex-1 space-y-1.5 overflow-y-auto p-3.5">
              {pickerChoices.length === 0 ? (
                <p className="py-6 text-center text-xs font-semibold text-slate-500">
                  Alasan tidak ditemukan.
                </p>
              ) : (
                pickerChoices.map((label) => {
                  const currentVal =
                    drafts[pickerTicket.id]?.category ??
                    pickerTicket.grouping?.trim() ??
                    "";
                  const selected = currentVal === label;
                  return (
                    <button
                      key={label}
                      type="button"
                      onClick={() => {
                        updateOrderDraft(pickerTicket, { category: label });
                        setPickerTicket(null);
                      }}
                      className={`flex min-h-[48px] w-full items-center justify-between gap-2 rounded-xl border px-3.5 py-2.5 text-left text-sm font-bold transition active:scale-[0.99] ${
                        selected
                          ? "border-[#00529B] bg-blue-50 text-[#00529B]"
                          : "border-slate-200 bg-white text-slate-800 hover:bg-slate-50"
                      }`}
                    >
                      <span>{label}</span>
                      {selected && (
                        <Check className="h-4.5 w-4.5 shrink-0 text-[#00529B]" aria-hidden="true" />
                      )}
                    </button>
                  );
                })
              )}
            </div>

            {/* Footer Bottom Sheet */}
            {(drafts[pickerTicket.id]?.category ||
              pickerTicket.grouping?.trim()) && (
              <div className="safe-bottom-bar border-t border-slate-100 bg-slate-50 px-4 pt-2.5">
                <button
                  type="button"
                  onClick={() => {
                    updateOrderDraft(pickerTicket, { category: "", note: "" });
                    setPickerTicket(null);
                  }}
                  className="min-h-[42px] w-full rounded-xl border border-red-200 bg-white text-xs font-bold text-red-600 active:bg-red-50"
                >
                  Batalkan Pilihan untuk Order Ini
                </button>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Sticky Bottom Action Bar Khusus HP (dengan safe-area) */}
      <div className="safe-bottom-bar fixed inset-x-0 bottom-0 z-30 border-t border-slate-200/90 bg-white/95 pt-2.5 backdrop-blur-md">
        <div className="mx-auto max-w-lg">
          <button
            type="submit"
            form="toko-report-form"
            disabled={saving || loading || readyToSendTickets.length === 0}
            className="flex min-h-[50px] w-full items-center justify-center gap-2 rounded-2xl bg-[#00529B] px-4 text-sm font-extrabold text-white shadow-sm transition hover:bg-[#003F7D] active:scale-[0.99] disabled:bg-slate-300 disabled:text-slate-500"
          >
            {saving ? (
              <Loader2 className="h-4.5 w-4.5 animate-spin" aria-hidden="true" />
            ) : (
              <Send className="h-4 w-4" aria-hidden="true" />
            )}
            <span>
              {saving
                ? "Mengirim ke SistemSAPA..."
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
