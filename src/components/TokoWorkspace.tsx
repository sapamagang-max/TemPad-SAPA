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
  ShieldAlert,
  UserCheck,
} from "lucide-react";
import type {
  DropdownOptionsMap,
  MonitoringTicket,
  PublicWorkflowNode,
  TokoSession,
} from "@/types/database";
import {
  DEFAULT_REQ_BATAL_CATEGORIES,
  TAG_REQ_BATAL_TOKO,
  extractTokoReqBatalInfo,
  isGenericPembatalanGrouping,
  isTokoReqBatalPendingAc,
  resolvePicProgressForAc,
} from "@/lib/ac-am-status";
import { computeTempadDaySla } from "@/components/SlaBadge";
import { formatWibLongDate, shiftWibDate } from "@/lib/date";
import { readDeviceCache, writeDeviceCache } from "@/lib/device-cache";
import { isTicketDone } from "@/lib/utils";

const REPORTER_STORAGE_KEY = "tempad_sapa_reporter_name";
const PERSONIL_STORAGE_KEY = "tempad_sapa_last_personil";
const TOKO_OPTIONS_CACHE_KEY = "tempad_sapa_toko_options_v2";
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
  cancelSubCategory: string;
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
    "[REQ BATAL TOKO]",
    "[REQ BATAL]",
    "[AKAN DIKIRIM]",
    "[SELESAI KIRIM]",
    "[SELESAI DIKIRIM]",
    "[BARANG DARI DC BELUM DIKIRIM]",
    "[BARANG SUDAH DITERIMA TIDAK BISA POD]",
  ];
  for (const p of prefixes) {
    if (trimmed.toUpperCase().startsWith(p)) {
      const rest = trimmed.slice(p.length).trim();
      const parenMatch = rest.match(/^\(([^)]+)\)\s*(.*)$/);
      return parenMatch ? parenMatch[2].trim() : rest;
    }
  }
  return trimmed;
}

function extractTokoSavedDraft(ticket: MonitoringTicket): OrderEditDraft {
  const tokoReqInfo = extractTokoReqBatalInfo(ticket);
  if (tokoReqInfo.isTokoReqBatal) {
    return {
      category: "Pembatalan Order",
      cancelSubCategory: tokoReqInfo.alasan,
      note: tokoReqInfo.catatan,
    };
  }
  return {
    category: ticket.grouping?.trim() ?? "",
    cancelSubCategory: "",
    note: cleanNotePrefix(ticket.kendala),
  };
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
  const [workflowNodes, setWorkflowNodes] = useState<PublicWorkflowNode[]>([]);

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

  // Draft lokal per order & inline dropdown picker (tidak menutupi layar HP)
  const [drafts, setDrafts] = useState<Record<number, OrderEditDraft>>({});
  const [openPickerId, setOpenPickerId] = useState<number | null>(null);
  const [pickerSearch, setPickerSearch] = useState("");
  const [copiedId, setCopiedId] = useState<number | null>(null);

  const lastFocusRefreshRef = useRef<number>(0);
  const motorTouchedRef = useRef<boolean>(false);
  const profileCollapsedInitRef = useRef<boolean>(false);

  // Tutup inline dropdown saat klik di luar kartu atau tekan Esc (tanpa kunci scroll layar)
  useEffect(() => {
    if (openPickerId === null) return;
    function handleOutside(e: MouseEvent) {
      const target = e.target as HTMLElement | null;
      if (!target?.closest(`[data-order-picker="${openPickerId}"]`)) {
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
      const cached = readDeviceCache<{
        options: DropdownOptionsMap;
        workflowNodes?: PublicWorkflowNode[];
      }>(TOKO_OPTIONS_CACHE_KEY, TOKO_OPTIONS_TTL_MS);
      if (cached?.options) {
        setOptions(cached.options);
        if (Array.isArray(cached.workflowNodes)) {
          setWorkflowNodes(cached.workflowNodes);
        }
      }
    });
    fetch("/api/options", { cache: "no-cache" })
      .then((res) => res.json())
      .then((data) => {
        if (active && data.ok && data.options) {
          const nodes = Array.isArray(data.workflowNodes)
            ? (data.workflowNodes as PublicWorkflowNode[])
            : [];
          setOptions(data.options);
          setWorkflowNodes(nodes);
          writeDeviceCache(TOKO_OPTIONS_CACHE_KEY, {
            options: data.options,
            workflowNodes: nodes,
          });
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

  const reqBatalSubOptions = useMemo(() => {
    const labels = (options.alasan_req_batal ?? [])
      .map((o) => o.label.trim())
      .filter((l) => Boolean(l) && !isGenericPembatalanGrouping(l));
    return labels.length > 0 ? labels : DEFAULT_REQ_BATAL_CATEGORIES;
  }, [options.alasan_req_batal]);

  const fetchTicketsData = useCallback(
    async (
      targetDate: string,
      includeSampaiTujuan: boolean,
      forceFresh = false,
      externalSignal?: AbortSignal
    ) => {
      const params = new URLSearchParams({
        tanggal: targetDate,
        includeYesterday: "1",
        showSampaiTujuan: includeSampaiTujuan ? "1" : "0",
      });
      if (forceFresh) {
        params.set("fresh", "1");
      }
      const url = `/api/tickets?${params.toString()}`;
      let lastErr: Error | null = null;
      for (let attempt = 0; attempt < 2; attempt++) {
        if (externalSignal?.aborted) {
          throw new DOMException("Aborted", "AbortError");
        }
        const ctrl = new AbortController();
        let timedOut = false;
        const timerId = window.setTimeout(() => {
          timedOut = true;
          ctrl.abort();
        }, 15_000);
        const onExternalAbort = () => ctrl.abort();
        externalSignal?.addEventListener("abort", onExternalAbort, { once: true });

        try {
          const res = await fetch(url, {
            cache: "no-cache",
            signal: ctrl.signal,
          });
          const data = await res.json().catch(() => ({}));
          if (res.ok && data.ok) {
            return data as TokoTicketsCachePayload;
          }
          const msg = data.error || "Gagal memuat data shipment.";
          const retryable =
            attempt === 0 &&
            (res.status === 503 ||
              res.status === 502 ||
              res.status === 504 ||
              /pool timed out|padat|sibuk/i.test(String(msg)));
          if (retryable) {
            await new Promise((r) => setTimeout(r, 1200));
            continue;
          }
          throw new Error(msg);
        } catch (err) {
          if (externalSignal?.aborted) {
            throw err;
          }
          const isTimeout =
            timedOut || (err instanceof DOMException && err.name === "AbortError");
          lastErr = isTimeout
            ? new Error(
                "Koneksi ke server melebihi batas waktu (15 detik). Ketuk Refresh untuk mencoba lagi."
              )
            : err instanceof Error
              ? err
              : new Error("Gagal memuat data shipment.");
          if (
            attempt === 0 &&
            (isTimeout ||
              /fetch|network|pool timed out|padat/i.test(lastErr.message))
          ) {
            await new Promise((r) => setTimeout(r, 1200));
            continue;
          }
          throw lastErr;
        } finally {
          window.clearTimeout(timerId);
          externalSignal?.removeEventListener("abort", onExternalAbort);
        }
      }
      throw lastErr ?? new Error("Gagal memuat data shipment.");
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
        const data = await fetchTicketsData(targetDate, includeSampaiTujuan, true);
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
    const ctrl = new AbortController();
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

    fetchTicketsData(tanggal, showSampaiTujuan, false, ctrl.signal)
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
        if (err instanceof DOMException && err.name === "AbortError") return;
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
      ctrl.abort();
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
      const current = prev[ticket.id] ?? extractTokoSavedDraft(ticket);
      const next: OrderEditDraft = { ...current, ...patch };
      if (
        patch.category !== undefined &&
        !isGenericPembatalanGrouping(patch.category)
      ) {
        next.cancelSubCategory = "";
      }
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

    // Validasi: jika Anak Toko memilih "Pembatalan Order", sub-alasan pembatalan WAJIB diisi
    const missingCancelSub = readyToSendTickets.find((t) => {
      const d = drafts[t.id];
      return (
        d &&
        isGenericPembatalanGrouping(d.category) &&
        !d.cancelSubCategory.trim()
      );
    });
    if (missingCancelSub) {
      setErrorMsg(
        `Shipment ${missingCancelSub.shipment}: untuk alasan Pembatalan Order, wajib memilih Detail Alasan Pembatalan terlebih dahulu.`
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
      const cleanCancelSub = d.cancelSubCategory.trim();
      const cleanNote = d.note.trim();
      const isCancelOrder = isGenericPembatalanGrouping(cleanCategory);

      // Jika Anak Toko memilih "Pembatalan Order":
      // - `grouping` langsung diisi sub-alasan spesifik (bukan "Pembatalan Order") agar Pareto & Google Sheets jelas.
      // - `kendala` diberi tag [REQ BATAL TOKO] (sub-alasan) agar muncul di paling atas menu AC/AM untuk validasi Bukti/Otorisasi.
      // - `status` tetap "Selesai" (jika AC/AM tidak memvalidasi Bukti/Otorisasi, data tetap selesai & tidak masuk /pengajuan HO).
      const report = isCancelOrder
        ? {
            status: "Selesai",
            kondisi_motor: kondisiMotorValue,
            jumlah_personil: parsedPersonil,
            nama_pejabat: cleanNama,
            grouping: cleanCancelSub,
            kendala: cleanNote
              ? `${TAG_REQ_BATAL_TOKO} (${cleanCancelSub}) ${cleanNote}`
              : `${TAG_REQ_BATAL_TOKO} (${cleanCancelSub})`,
          }
        : {
            status: "Selesai",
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
    (t: MonitoringTicket) => {
      const picProgress = resolvePicProgressForAc(t, workflowNodes);
      // Jika PIC HO mengembalikan feedback (misal POD Terkunci / Ditolak), tetap tampilkan di tab Perlu Diisi
      if (picProgress?.needsAcAction) return false;
      return isTicketSent(t) || isTicketDone(t.status);
    },
    [workflowNodes]
  );

  const needsActionCount = useMemo(
    () =>
      activeDayTickets.filter(
        (t) => resolvePicProgressForAc(t, workflowNodes)?.needsAcAction
      ).length,
    [activeDayTickets, workflowNodes]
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

  function toggleOrderDropdown(ticketId: number) {
    setPickerSearch("");
    setOpenPickerId((prev) => (prev === ticketId ? null : ticketId));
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

      {/* Peringatan ringkas kewenangan AC/AM (menonjol tapi tidak mengganggu) */}
      <div className="flex items-start gap-2 rounded-xl border border-amber-300 bg-amber-50/95 px-3 py-2 text-[11.5px] font-semibold text-amber-950 shadow-2xs">
        <ShieldAlert
          className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-700"
          aria-hidden="true"
        />
        <p className="leading-snug">
          <span className="font-extrabold text-amber-900">Perhatian:</span>{" "}
          Pengajuan kendala <strong>pembatalan</strong> atau{" "}
          <strong>POD</strong> hanya dapat dilakukan oleh{" "}
          <strong>AC/AM</strong> dengan melampirkan bukti pendukung.
        </p>
      </div>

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

        {/* Banner Feedback PIC HO untuk Anak Toko jika ada POD Terkunci / Ditolak */}
        {!loading && needsActionCount > 0 && (
          <div className="flex items-start gap-2 rounded-2xl border border-orange-300 bg-orange-50 px-3.5 py-2.5 text-xs text-orange-950 shadow-2xs">
            <AlertCircle
              className="mt-0.5 h-4 w-4 shrink-0 text-orange-600"
              aria-hidden="true"
            />
            <div className="min-w-0">
              <p className="font-extrabold">
                Ada {needsActionCount} pesanan dengan Feedback dari PIC HO
              </p>
              <p className="mt-0.5 text-[11px] font-medium text-orange-900/90">
                Beberapa pengajuan belum bisa diproses HO (misal POD Terkunci / Ditolak). Mohon cek status pada kartu pesanan dan koordinasikan dengan AC Anda.
              </p>
            </div>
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
              const picProgress = resolvePicProgressForAc(ticket, workflowNodes);
              const hasOverlaidPic =
                !localDraft?.category.trim() &&
                Boolean(picProgress && picProgress.state !== "WAITING");
              const needsPicFollowup = Boolean(picProgress?.needsAcAction);
              const hasLocalFill = Boolean(localDraft?.category.trim());

              const savedDraft = extractTokoSavedDraft(ticket);
              const activeCategory = localDraft?.category ?? savedDraft.category;
              const activeCancelSub =
                localDraft?.cancelSubCategory ?? savedDraft.cancelSubCategory;
              const activeNote =
                localDraft !== undefined ? localDraft.note : savedDraft.note;
              const isCancelOrderSelected =
                isGenericPembatalanGrouping(activeCategory);
              const missingCancelSub =
                isCancelOrderSelected && !activeCancelSub.trim();
              const isSavedTokoReqBatal =
                !hasLocalFill && isTokoReqBatalPendingAc(ticket);

              const statusPill = hasLocalFill
                ? missingCancelSub
                  ? {
                      label: "Pilih Detail Batal",
                      cls: "bg-red-100 text-red-700",
                    }
                  : { label: "Siap Kirim", cls: "bg-blue-100 text-[#00529B]" }
                : isSavedTokoReqBatal
                  ? {
                      label: "Req Batal (Menunggu Validasi AC)",
                      cls: "border border-amber-300 bg-amber-100 text-amber-900",
                    }
                  : hasOverlaidPic && picProgress
                    ? {
                        label: picProgress.label,
                        cls: `border ${picProgress.pillClass}`,
                      }
                    : done
                      ? {
                          label: "Selesai",
                          cls: "bg-emerald-100 text-emerald-800",
                        }
                      : sent
                        ? {
                            label: "Terkirim",
                            cls: "bg-emerald-50 text-emerald-700",
                          }
                        : {
                            label: "Belum",
                            cls: "bg-amber-100 text-amber-800",
                          };

              const daySlaVal =
                typeof ticket.day_sla === "number" && ticket.day_sla >= 1
                  ? ticket.day_sla
                  : computeTempadDaySla(
                      ticket.tanggal,
                      ticket.shipment,
                      ticket.ship_date
                    );
              const compactSla =
                daySlaVal !== null && daySlaVal >= 1
                  ? `⚠️ ${daySlaVal} Hari`
                  : formatCompactSla(ticket.sla);
              const isDaySlaBadge = daySlaVal !== null && daySlaVal >= 1;
              const displayJam = formatJamColon(ticket.last_jam ?? ticket.jam);

              const isDropdownOpen = openPickerId === ticket.id;
              const baseChoices =
                activeCategory && !groupingOptions.includes(activeCategory)
                  ? [activeCategory, ...groupingOptions]
                  : groupingOptions;
              const dropdownChoices = pickerSearch.trim()
                ? baseChoices.filter((c) =>
                    c.toLowerCase().includes(pickerSearch.trim().toLowerCase())
                  )
                : baseChoices;

              return (
                <article
                  key={ticket.id}
                  data-order-picker={ticket.id}
                  className={`space-y-2.5 rounded-2xl border p-3.5 shadow-2xs transition-colors ${
                    hasLocalFill
                      ? "border-[#00529B] bg-blue-50/30"
                      : needsPicFollowup
                        ? "border-orange-400 bg-orange-50/35 ring-1 ring-orange-200"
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
                          className={`inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-extrabold whitespace-nowrap ${
                            isDaySlaBadge
                              ? "bg-[#E31E24] text-white"
                              : getCompactSlaClasses(ticket.sla)
                          }`}
                        >
                          {compactSla}
                        </span>
                      )}
                    </div>
                  </div>

                  {/* Row 2: Nama Konsumen + Status Pill (Status Timpa dari PIC HO) */}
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

                  {needsPicFollowup && picProgress && (
                    <div className="flex items-start gap-1.5 rounded-xl border border-orange-300/90 bg-orange-50 px-2.5 py-2 text-[11px] font-bold text-orange-950">
                      <AlertCircle
                        className="mt-0.5 h-3.5 w-3.5 shrink-0 text-orange-600"
                        aria-hidden="true"
                      />
                      <span className="leading-snug">
                        Feedback PIC HO: {picProgress.label}
                        {picProgress.picName ? ` (${picProgress.picName})` : ""} — mohon cek pesanan dan koordinasikan dengan AC.
                      </span>
                    </div>
                  )}

                  {/* Row 3: Modern Inline Reason Dropdown (Tanpa Menutup Layar HP) */}
                  <div className="space-y-2">
                    <button
                      type="button"
                      onClick={() => toggleOrderDropdown(ticket.id)}
                      aria-expanded={isDropdownOpen}
                      className={`flex min-h-[46px] w-full items-center justify-between gap-2 rounded-xl border px-3.5 py-2 text-left text-sm transition active:scale-[0.99] ${
                        isDropdownOpen
                          ? "border-[#00529B] bg-white ring-2 ring-[#00529B]/20 font-bold text-slate-900"
                          : activeCategory
                            ? "border-[#00529B]/40 bg-[#00529B]/[0.06] font-bold text-slate-900"
                            : "border-slate-300 bg-slate-50 font-semibold text-slate-500 hover:bg-white"
                      }`}
                    >
                      <span className="truncate">
                        {activeCategory || "Pilih alasan keterlambatan..."}
                      </span>
                      <ChevronDown
                        className={`h-4 w-4 shrink-0 text-slate-400 transition-transform duration-150 ${
                          isDropdownOpen ? "rotate-180 text-[#00529B]" : ""
                        }`}
                        aria-hidden="true"
                      />
                    </button>

                    {isDropdownOpen && (
                      <div className="overflow-hidden rounded-xl border border-slate-200 bg-white shadow-lg shadow-slate-900/10 ring-1 ring-slate-900/5">
                        {baseChoices.length > 7 && (
                          <div className="border-b border-slate-100 bg-slate-50/70 p-2">
                            <div className="relative">
                              <Search
                                className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400"
                                aria-hidden="true"
                              />
                              <input
                                type="text"
                                value={pickerSearch}
                                onChange={(e) => setPickerSearch(e.target.value)}
                                placeholder="Cari alasan..."
                                className="h-9 w-full rounded-lg border border-slate-200 bg-white pl-8 pr-3 text-xs font-semibold text-slate-900 focus:border-[#00529B] focus:outline-none"
                              />
                            </div>
                          </div>
                        )}

                        <div className="max-h-56 divide-y divide-slate-100 overflow-y-auto p-1">
                          {dropdownChoices.length === 0 ? (
                            <p className="py-4 text-center text-xs font-semibold text-slate-500">
                              Alasan tidak ditemukan.
                            </p>
                          ) : (
                            dropdownChoices.map((label) => {
                              const selected = activeCategory === label;
                              return (
                                <button
                                  key={label}
                                  type="button"
                                  onClick={() => {
                                    updateOrderDraft(ticket, { category: label });
                                    setOpenPickerId(null);
                                  }}
                                  className={`flex min-h-[42px] w-full items-center justify-between gap-2 rounded-lg px-3 py-2 text-left text-xs font-bold transition ${
                                    selected
                                      ? "bg-blue-50 text-[#00529B]"
                                      : "text-slate-700 hover:bg-slate-50 active:bg-slate-100"
                                  }`}
                                >
                                  <span className="leading-snug">{label}</span>
                                  <span
                                    className={`flex h-5 w-5 shrink-0 items-center justify-center rounded-full border ${
                                      selected
                                        ? "border-[#00529B] bg-[#00529B] text-white"
                                        : "border-slate-300 bg-white"
                                    }`}
                                  >
                                    {selected && (
                                      <Check className="h-3 w-3" aria-hidden="true" />
                                    )}
                                  </span>
                                </button>
                              );
                            })
                          )}
                        </div>

                        {activeCategory && (
                          <div className="border-t border-slate-100 bg-slate-50 p-1.5">
                            <button
                              type="button"
                              onClick={() => {
                                updateOrderDraft(ticket, {
                                  category: "",
                                  cancelSubCategory: "",
                                  note: "",
                                });
                                setOpenPickerId(null);
                              }}
                              className="min-h-[36px] w-full rounded-lg text-xs font-bold text-red-600 hover:bg-red-50"
                            >
                              Kosongkan Pilihan
                            </button>
                          </div>
                        )}
                      </div>
                    )}
                  </div>

                  {/* Mandatory Sub-Dropdown saat Anak Toko memilih "Pembatalan Order" */}
                  {isCancelOrderSelected && (
                    <div
                      className={`space-y-1.5 rounded-xl border p-2.5 ${
                        missingCancelSub
                          ? "border-red-300 bg-red-50/70"
                          : "border-amber-300 bg-amber-50/60"
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <label
                          htmlFor={`toko-cancel-sub-${ticket.id}`}
                          className="text-[11px] font-extrabold uppercase tracking-wide text-slate-800"
                        >
                          Detail Alasan Pembatalan Order
                        </label>
                        <span
                          className={`rounded px-1.5 py-0.5 text-[9.5px] font-extrabold ${
                            missingCancelSub
                              ? "bg-red-600 text-white"
                              : "bg-amber-200 text-amber-950"
                          }`}
                        >
                          WAJIB DIISI
                        </span>
                      </div>

                      <div className="relative">
                        <select
                          id={`toko-cancel-sub-${ticket.id}`}
                          value={activeCancelSub}
                          onChange={(e) => {
                            updateOrderDraft(ticket, {
                              category: activeCategory,
                              cancelSubCategory: e.target.value,
                            });
                          }}
                          className={`min-h-[44px] w-full appearance-none rounded-xl border bg-white pl-3 pr-9 text-xs font-bold focus:outline-none focus:ring-2 ${
                            missingCancelSub
                              ? "border-red-400 text-red-700 focus:border-red-500 focus:ring-red-200"
                              : "border-amber-400 text-slate-900 focus:border-[#00529B] focus:ring-[#00529B]/20"
                          }`}
                        >
                          <option value="">
                            -- Pilih kategori / alasan pembatalan... --
                          </option>
                          {activeCancelSub &&
                            !reqBatalSubOptions.includes(activeCancelSub) && (
                              <option value={activeCancelSub}>
                                {activeCancelSub}
                              </option>
                            )}
                          {reqBatalSubOptions.map((sub) => (
                            <option key={sub} value={sub}>
                              {sub}
                            </option>
                          ))}
                        </select>
                        <ChevronDown
                          className="pointer-events-none absolute right-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-500"
                          aria-hidden="true"
                        />
                      </div>

                      <p className="text-[11px] font-semibold leading-snug text-amber-950/90">
                        Pesanan ini akan langsung muncul di posisi teratas menu AC/AM untuk validasi Bukti / Otorisasi pembatalan.
                      </p>
                    </div>
                  )}

                  {/* Optional Note */}
                  {(activeCategory || activeNote) && (
                    <input
                      type="text"
                      value={activeNote}
                      onChange={(e) =>
                        updateOrderDraft(ticket, {
                          category: activeCategory,
                          cancelSubCategory: activeCancelSub,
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
