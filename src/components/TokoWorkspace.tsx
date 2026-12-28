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
  isTagiOrderType,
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

  // Draft lokal per order & accordion compact untuk layar HP
  const [drafts, setDrafts] = useState<Record<number, OrderEditDraft>>({});
  const [expandedId, setExpandedId] = useState<number | null>(null);
  const [expandAllMobile, setExpandAllMobile] = useState(false);
  const [copiedId, setCopiedId] = useState<number | null>(null);

  const lastFocusRefreshRef = useRef<number>(0);
  const motorTouchedRef = useRef<boolean>(false);
  const profileCollapsedInitRef = useRef<boolean>(false);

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

  function toggleMobileRow(ticketId: number) {
    if (expandAllMobile) {
      setExpandAllMobile(false);
      setExpandedId(null);
      return;
    }
    setExpandedId((prev) => (prev === ticketId ? null : ticketId));
  }

  return (
    <div className="space-y-2.5">
      {/* Toast Sukses */}
      {toastMsg && (
        <div
          role="status"
          className="fixed bottom-20 left-3 right-3 z-50 mx-auto flex max-w-md items-center gap-2 rounded-xl bg-[#107C41] px-4 py-2.5 text-xs font-bold text-white shadow-lg sm:left-auto sm:right-5 sm:text-sm"
        >
          <CheckCircle2 className="h-4 w-4 shrink-0" aria-hidden="true" />
          <span>{toastMsg}</span>
        </div>
      )}

      {/* Bar Kontrol Tanggal, Peringatan & Refresh */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <button
            type="button"
            onClick={() => setShowDatePicker((v) => !v)}
            className="inline-flex h-9 min-w-0 items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-2.5 text-xs font-bold text-slate-800 hover:bg-slate-50"
          >
            <Calendar className="h-3.5 w-3.5 shrink-0 text-[#00529B]" aria-hidden="true" />
            <span className="truncate">{formatWibLongDate(tanggal)}</span>
          </button>

          <div className="hidden items-center gap-1.5 rounded-lg border border-amber-300 bg-amber-50 px-2.5 py-1.5 text-[11px] font-semibold text-amber-950 lg:flex">
            <ShieldAlert className="h-3.5 w-3.5 shrink-0 text-amber-700" aria-hidden="true" />
            <span>
              Validasi bukti <strong>pembatalan</strong> / <strong>POD</strong> dilakukan oleh <strong>AC/AM</strong>.
            </span>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            onClick={() => loadTickets(tanggal, showSampaiTujuan)}
            disabled={loading || refreshing}
            aria-label="Muat ulang pesanan"
            className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-2.5 text-xs font-bold text-slate-700 hover:bg-slate-50 disabled:opacity-60"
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
            className={`inline-flex h-9 w-9 items-center justify-center rounded-lg border ${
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
        <div className="flex max-w-md items-center gap-2 rounded-xl border border-slate-300 bg-white p-2.5">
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
            className="flex-1 bg-transparent text-xs font-bold text-slate-900 focus:outline-none"
          />
          <button
            type="button"
            onClick={() => setShowDatePicker(false)}
            className="rounded-lg bg-slate-100 px-2.5 py-1 text-xs font-bold text-slate-700"
          >
            Tutup
          </button>
        </div>
      )}

      {/* Peringatan ringkas khusus layar HP (desktop sudah tampil di bar atas) */}
      <div className="flex items-start gap-2 rounded-lg border border-amber-300 bg-amber-50 px-2.5 py-1.5 text-[11px] font-semibold text-amber-950 lg:hidden">
        <ShieldAlert
          className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-700"
          aria-hidden="true"
        />
        <p className="leading-snug">
          Bukti <strong>pembatalan</strong> / <strong>POD</strong> divalidasi oleh{" "}
          <strong>AC/AM</strong>. Pilih <em>Pembatalan Order</em> agar naik ke daftar teratas AC.
        </p>
      </div>

      <form
        id="toko-report-form"
        onSubmit={handleSubmitReport}
        className="space-y-2.5"
      >
        {/* Info Pelapor & Motor — Ringkas 1 baris saat sudah diisi, atau grid 1 baris di desktop */}
        {!editingProfile && profileComplete ? (
          <div className="flex items-center justify-between gap-2 rounded-xl border border-slate-200 bg-white px-3 py-2">
            <div className="flex min-w-0 items-center gap-2">
              <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-blue-50 text-[#00529B]">
                <UserCheck className="h-3.5 w-3.5" aria-hidden="true" />
              </div>
              <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-xs">
                <span className="truncate font-extrabold text-slate-900">
                  {namaPejabat}
                </span>
                <span className="text-slate-300">•</span>
                <span className="font-mono font-bold tabular-nums text-slate-700">
                  {jumlahPersonil} Org
                </span>
                <span className="text-slate-300">•</span>
                <span
                  className={`truncate font-bold ${
                    motorMode === "BAIK" ? "text-[#107C41]" : "text-[#E31E24]"
                  }`}
                >
                  {motorMode === "BAIK" ? "Motor Ready" : kondisiMotorDetail}
                </span>
              </div>
            </div>

            <button
              type="button"
              onClick={() => setEditingProfile(true)}
              className="inline-flex h-7 shrink-0 items-center gap-1 rounded-lg border border-slate-200 bg-slate-50 px-2.5 text-[11px] font-bold text-slate-700 hover:bg-slate-100"
            >
              <Edit3 className="h-3 w-3" aria-hidden="true" />
              <span>Ubah</span>
            </button>
          </div>
        ) : (
          <section className="space-y-2.5 rounded-xl border border-slate-200 bg-white p-3">
            <div className="flex items-center justify-between">
              <p className="text-[11px] font-extrabold uppercase tracking-wide text-slate-500">
                Info Petugas &amp; Kondisi Motor
              </p>
              {profileComplete && (
                <button
                  type="button"
                  onClick={() => setEditingProfile(false)}
                  className="rounded-md bg-blue-50 px-2 py-0.5 text-[11px] font-bold text-[#00529B]"
                >
                  Ringkas
                </button>
              )}
            </div>

            <div className="grid grid-cols-12 gap-2.5 lg:items-end">
              <div className="col-span-7 lg:col-span-4">
                <label
                  htmlFor="toko-cos-name"
                  className="block text-[11px] font-bold text-slate-600"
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
                  className="mt-1 h-10 w-full rounded-lg border border-slate-300 bg-white px-2.5 text-xs font-semibold text-slate-900 placeholder:font-normal placeholder:text-slate-400 focus:border-[#00529B] focus:outline-none focus:ring-2 focus:ring-[#00529B]/15"
                />
              </div>

              <div className="col-span-5 lg:col-span-2">
                <label
                  htmlFor="toko-personil-count"
                  className="block text-[11px] font-bold text-slate-600"
                >
                  Personil <span className="text-red-500">*</span>
                </label>
                <div className="mt-1 flex h-10 items-center overflow-hidden rounded-lg border border-slate-300 bg-white">
                  <button
                    type="button"
                    onClick={() => stepPersonil(-1)}
                    aria-label="Kurangi personil"
                    className="flex h-full w-9 shrink-0 items-center justify-center text-slate-600 hover:bg-slate-100"
                  >
                    <Minus className="h-3.5 w-3.5" aria-hidden="true" />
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
                    className="min-w-0 flex-1 bg-transparent text-center font-mono text-xs font-extrabold tabular-nums text-slate-900 focus:outline-none"
                  />
                  <button
                    type="button"
                    onClick={() => stepPersonil(1)}
                    aria-label="Tambah personil"
                    className="flex h-full w-9 shrink-0 items-center justify-center text-slate-600 hover:bg-slate-100"
                  >
                    <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                  </button>
                </div>
              </div>

              <div className="col-span-12 lg:col-span-6">
                <p className="text-[11px] font-bold text-slate-600">
                  Kondisi Motor <span className="text-red-500">*</span>
                </p>
                <div className="mt-1 grid grid-cols-2 gap-1.5">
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
                        className={`h-10 rounded-lg border px-2.5 text-xs font-bold transition active:scale-[0.99] ${
                          checked
                            ? opt.id === "BAIK"
                              ? "border-[#107C41] bg-emerald-50 text-[#107C41]"
                              : "border-[#E31E24] bg-red-50 text-[#E31E24]"
                            : "border-slate-200 bg-slate-50 text-slate-600"
                        }`}
                      >
                        {checked ? (opt.id === "BAIK" ? "✓ " : "⚠ ") : ""}
                        {opt.label}
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>

            {motorMode === "RUSAK" && (
              <div className="flex flex-wrap gap-1.5 pt-0.5">
                {RUSAK_MOTOR_SUBOPTIONS.map((sub) => (
                  <button
                    key={sub}
                    type="button"
                    onClick={() => {
                      motorTouchedRef.current = true;
                      setKondisiMotorDetail(sub);
                    }}
                    className={`min-h-[32px] rounded-md border px-2.5 text-[11px] font-bold transition-colors ${
                      kondisiMotorDetail === sub
                        ? "border-[#E31E24] bg-[#E31E24] text-white"
                        : "border-slate-200 bg-slate-50 text-slate-600 hover:bg-slate-100"
                    }`}
                  >
                    {sub}
                  </button>
                ))}
              </div>
            )}
          </section>
        )}

        {/* Toolbar Gabungan: Hari Ini/Kemarin + Perlu Diisi/Terkirim + Cari */}
        <div className="flex flex-col gap-2 rounded-xl border border-slate-200 bg-white p-2 lg:flex-row lg:items-center lg:justify-between">
          <div className="grid grid-cols-2 gap-1 rounded-lg bg-slate-100 p-0.5 lg:flex lg:shrink-0">
            <button
              type="button"
              onClick={() => {
                setActiveDay("TODAY");
                setOrderTab("PENDING");
                setExpandedId(null);
              }}
              className={`flex h-9 items-center justify-center gap-1.5 rounded-md px-3 text-xs font-extrabold transition ${
                activeDay === "TODAY"
                  ? "bg-[#00529B] text-white"
                  : "text-slate-600 hover:text-slate-900"
              }`}
            >
              <span>Hari Ini</span>
              <span
                className={`rounded-full px-1.5 py-0.5 font-mono text-[10.5px] font-extrabold tabular-nums ${
                  activeDay === "TODAY"
                    ? "bg-white/20 text-white"
                    : todayPendingCount > 0
                      ? "bg-amber-200 text-amber-900"
                      : "bg-slate-200 text-slate-600"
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
                setExpandedId(null);
              }}
              className={`flex h-9 items-center justify-center gap-1.5 rounded-md px-3 text-xs font-extrabold transition ${
                activeDay === "YESTERDAY"
                  ? "bg-[#00529B] text-white"
                  : "text-slate-600 hover:text-slate-900"
              }`}
            >
              <span>Kemarin</span>
              <span
                className={`rounded-full px-1.5 py-0.5 font-mono text-[10.5px] font-extrabold tabular-nums ${
                  activeDay === "YESTERDAY"
                    ? "bg-white/20 text-white"
                    : yesterdayPendingCount > 0
                      ? "bg-amber-200 text-amber-900"
                      : "bg-slate-200 text-slate-600"
                }`}
              >
                {yesterdayTickets.length}
              </span>
            </button>
          </div>

          {!loading && activeDayTickets.length > 0 && (
            <div className="flex flex-1 items-center justify-between gap-2 lg:justify-end">
              <div className="flex shrink-0 items-center gap-1 rounded-lg bg-slate-100 p-0.5">
                <button
                  type="button"
                  onClick={() => {
                    setOrderTab("PENDING");
                    setExpandedId(null);
                  }}
                  className={`h-8 rounded-md px-2.5 text-xs font-bold transition ${
                    orderTab === "PENDING"
                      ? "bg-amber-100 text-amber-950"
                      : "text-slate-600 hover:text-slate-900"
                  }`}
                >
                  Perlu Diisi ({pendingList.length})
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setOrderTab("DONE");
                    setExpandedId(null);
                  }}
                  className={`h-8 rounded-md px-2.5 text-xs font-bold transition ${
                    orderTab === "DONE"
                      ? "bg-emerald-100 text-emerald-950"
                      : "text-slate-600 hover:text-slate-900"
                  }`}
                >
                  Terkirim ({doneList.length})
                </button>
              </div>

              {activeDayTickets.length > 3 && (
                <div className="relative min-w-0 flex-1 lg:max-w-[240px]">
                  <Search
                    className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400"
                    aria-hidden="true"
                  />
                  <input
                    type="text"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    placeholder="Cari shipment / konsumen..."
                    aria-label="Cari shipment atau konsumen"
                    className="h-9 w-full rounded-lg border border-slate-300 bg-white pl-8 pr-2.5 text-xs font-semibold text-slate-900 placeholder:font-normal placeholder:text-slate-400 focus:border-[#00529B] focus:outline-none"
                  />
                </div>
              )}
            </div>
          )}
        </div>

        {/* Banner Feedback PIC HO untuk Anak Toko jika ada POD Terkunci / Ditolak */}
        {!loading && needsActionCount > 0 && (
          <div className="flex items-start gap-2 rounded-xl border border-orange-300 bg-orange-50 px-3 py-2 text-xs text-orange-950">
            <AlertCircle
              className="mt-0.5 h-4 w-4 shrink-0 text-orange-600"
              aria-hidden="true"
            />
            <div className="min-w-0">
              <p className="font-extrabold">
                Ada {needsActionCount} pesanan dengan Feedback dari PIC HO
              </p>
              <p className="mt-0.5 text-[11px] font-medium text-orange-900/90">
                Beberapa pengajuan belum bisa diproses HO (misal POD Terkunci / Ditolak). Mohon cek status pada daftar pesanan dan koordinasikan dengan AC Anda.
              </p>
            </div>
          </div>
        )}

        {/* Daftar Pesanan */}
        {loading ? (
          <div className="flex items-center justify-center gap-2 rounded-xl border border-slate-200 bg-white py-12 text-xs font-semibold text-slate-500">
            <Loader2 className="h-4 w-4 animate-spin text-[#00529B]" aria-hidden="true" />
            <span>Memuat data pesanan...</span>
          </div>
        ) : activeDayTickets.length === 0 ? (
          <div className="rounded-xl border border-dashed border-slate-300 bg-white px-4 py-8 text-center">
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
                className="mt-3 inline-flex min-h-[38px] items-center gap-1.5 rounded-lg bg-blue-50 px-3 py-1.5 text-xs font-bold text-[#00529B]"
              >
                <Calendar className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Cek Tanggal Terakhir ({latestAvailableDate})</span>
              </button>
            )}
          </div>
        ) : visibleList.length === 0 ? (
          <div className="rounded-xl border border-emerald-200 bg-emerald-50/70 px-4 py-7 text-center">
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
                className="mt-2.5 inline-flex min-h-[36px] items-center rounded-lg bg-white px-3 text-xs font-bold text-emerald-800 ring-1 ring-emerald-200"
              >
                Lihat {doneList.length} Order Terkirim
              </button>
            )}
          </div>
        ) : (
          <>
            {/* ============================================================== */}
            {/* DESKTOP VIEW (lg+): Tabel Spreadsheet Padat Inline — 14+ Baris */}
            {/* ============================================================== */}
            <div className="hidden overflow-hidden rounded-xl border border-slate-300 bg-white lg:block">
              <div className="overflow-x-auto">
                <table className="w-full border-collapse text-left">
                  <thead>
                    <tr className="border-b border-slate-300 bg-slate-100 text-[11px] font-extrabold uppercase tracking-wide text-slate-600">
                      <th className="w-10 px-2.5 py-2 text-center">#</th>
                      <th className="w-[185px] px-2.5 py-2">Shipment / Tipe</th>
                      <th className="w-[175px] px-2.5 py-2">Konsumen</th>
                      <th className="w-[115px] px-2.5 py-2">Jam &amp; SLA</th>
                      <th className="w-[130px] px-2.5 py-2">Status</th>
                      <th className="min-w-[240px] px-2.5 py-2">
                        Alasan Keterlambatan
                      </th>
                      <th className="w-[200px] px-2.5 py-2">Catatan (Opsional)</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-200 text-xs">
                    {visibleList.map((ticket, idx) => {
                      const localDraft = drafts[ticket.id];
                      const sent = isTicketSent(ticket);
                      const done = isTicketDone(ticket.status);
                      const picProgress = resolvePicProgressForAc(
                        ticket,
                        workflowNodes
                      );
                      const hasOverlaidPic =
                        !localDraft?.category.trim() &&
                        Boolean(picProgress && picProgress.state !== "WAITING");
                      const needsPicFollowup = Boolean(picProgress?.needsAcAction);
                      const hasLocalFill = Boolean(localDraft?.category.trim());

                      const savedDraft = extractTokoSavedDraft(ticket);
                      const activeCategory =
                        localDraft?.category ?? savedDraft.category;
                      const activeCancelSub =
                        localDraft?.cancelSubCategory ??
                        savedDraft.cancelSubCategory;
                      const activeNote =
                        localDraft !== undefined
                          ? localDraft.note
                          : savedDraft.note;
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
                          : {
                              label: "Siap Kirim",
                              cls: "bg-blue-100 text-[#00529B]",
                            }
                        : isSavedTokoReqBatal
                          ? {
                              label: "Req Batal → AC",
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
                        typeof ticket.day_sla === "number" &&
                        ticket.day_sla >= 1
                          ? ticket.day_sla
                          : computeTempadDaySla(
                              ticket.tanggal,
                              ticket.shipment,
                              ticket.ship_date,
                              ticket.order_type
                            );
                      const compactSla =
                        daySlaVal !== null && daySlaVal >= 1
                          ? `⚠️ ${daySlaVal} Hari`
                          : formatCompactSla(ticket.sla);
                      const isDaySlaBadge =
                        daySlaVal !== null && daySlaVal >= 1;
                      const displayJam = formatJamColon(
                        ticket.last_jam ?? ticket.jam
                      );

                      const baseChoices =
                        activeCategory &&
                        !groupingOptions.includes(activeCategory)
                          ? [activeCategory, ...groupingOptions]
                          : groupingOptions;

                      return (
                        <tr
                          key={ticket.id}
                          className={`transition-colors ${
                            missingCancelSub
                              ? "bg-red-50/50"
                              : hasLocalFill
                                ? "bg-blue-50/45"
                                : needsPicFollowup
                                  ? "bg-orange-50/55"
                                  : idx % 2 === 1
                                    ? "bg-slate-50/45 hover:bg-slate-50"
                                    : "bg-white hover:bg-slate-50/70"
                          }`}
                        >
                          <td className="px-2.5 py-1.5 text-center font-mono text-[11px] font-bold tabular-nums text-slate-400">
                            {idx + 1}
                          </td>

                          <td className="px-2.5 py-1.5 align-middle">
                            <div className="flex items-center gap-1.5">
                              <button
                                type="button"
                                onClick={() => copyShipment(ticket)}
                                title={`Salin ${ticket.shipment}`}
                                className="inline-flex items-center gap-1 font-mono text-xs font-extrabold tracking-tight text-slate-900 hover:text-[#00529B]"
                              >
                                <span>{ticket.shipment}</span>
                                {copiedId === ticket.id ? (
                                  <Check
                                    className="h-3 w-3 text-emerald-600"
                                    aria-hidden="true"
                                  />
                                ) : (
                                  <Copy
                                    className="h-3 w-3 text-slate-400"
                                    aria-hidden="true"
                                  />
                                )}
                              </button>
                              <span className="rounded bg-slate-100 px-1.5 py-0.5 text-[10px] font-bold text-slate-600">
                                {ticket.tipe}
                              </span>
                              {isTagiOrderType(ticket.order_type) && (
                                <span
                                  title="Order Type: TAG I"
                                  className="inline-flex shrink-0 -rotate-1 items-center rounded border border-indigo-900 bg-indigo-600 px-1.5 py-0.25 text-[9px] font-black tracking-wide text-white"
                                >
                                  TAG I
                                </span>
                              )}
                            </div>
                          </td>

                          <td className="max-w-[175px] px-2.5 py-1.5 align-middle">
                            <p
                              className="truncate font-bold text-slate-800"
                              title={ticket.nama_konsumen || "-"}
                            >
                              {ticket.nama_konsumen || "-"}
                            </p>
                          </td>

                          <td className="px-2.5 py-1.5 align-middle whitespace-nowrap">
                            <div className="flex items-center gap-1.5">
                              <span className="font-mono text-[11px] font-bold tabular-nums text-slate-600">
                                {displayJam}
                              </span>
                              {compactSla && (
                                <span
                                  className={`inline-flex rounded px-1.5 py-0.5 font-mono text-[10px] font-extrabold tabular-nums ${
                                    isDaySlaBadge
                                      ? "bg-[#E31E24] text-white"
                                      : getCompactSlaClasses(ticket.sla)
                                  }`}
                                >
                                  {compactSla}
                                </span>
                              )}
                            </div>
                          </td>

                          <td className="px-2.5 py-1.5 align-middle">
                            <div className="flex flex-col items-start gap-0.5">
                              <span
                                className={`inline-flex rounded px-1.5 py-0.5 text-[10.5px] font-extrabold ${statusPill.cls}`}
                              >
                                {statusPill.label}
                              </span>
                              {needsPicFollowup && picProgress && (
                                <span className="text-[10px] font-bold text-orange-700">
                                  Koordinasi AC
                                </span>
                              )}
                            </div>
                          </td>

                          <td className="px-2.5 py-1.5 align-middle">
                            <div className="flex flex-col gap-1.5">
                              <div className="relative">
                                <select
                                  value={activeCategory}
                                  aria-label={`Alasan ${ticket.shipment}`}
                                  onChange={(e) =>
                                    updateOrderDraft(ticket, {
                                      category: e.target.value,
                                    })
                                  }
                                  className={`h-8 w-full appearance-none rounded-md border pl-2.5 pr-7 text-xs font-bold focus:outline-none focus:ring-2 ${
                                    activeCategory
                                      ? "border-[#00529B]/50 bg-white text-slate-900 focus:border-[#00529B] focus:ring-[#00529B]/15"
                                      : "border-slate-300 bg-slate-50 text-slate-500 focus:border-[#00529B] focus:bg-white focus:ring-[#00529B]/15"
                                  }`}
                                >
                                  <option value="">
                                    -- Pilih alasan keterlambatan --
                                  </option>
                                  {baseChoices.map((label) => (
                                    <option key={label} value={label}>
                                      {label}
                                    </option>
                                  ))}
                                </select>
                                <ChevronDown
                                  className="pointer-events-none absolute right-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400"
                                  aria-hidden="true"
                                />
                              </div>

                              {isCancelOrderSelected && (
                                <div className="relative">
                                  <select
                                    value={activeCancelSub}
                                    aria-label={`Detail pembatalan ${ticket.shipment}`}
                                    onChange={(e) =>
                                      updateOrderDraft(ticket, {
                                        category: activeCategory,
                                        cancelSubCategory: e.target.value,
                                      })
                                    }
                                    className={`h-8 w-full appearance-none rounded-md border pl-2.5 pr-7 text-xs font-bold focus:outline-none focus:ring-2 ${
                                      missingCancelSub
                                        ? "border-[#E31E24] bg-red-50 text-red-700 focus:ring-red-200"
                                        : "border-amber-400 bg-amber-50/70 text-slate-900 focus:border-[#00529B] focus:ring-[#00529B]/15"
                                    }`}
                                  >
                                    <option value="">
                                      WAJIB: Pilih detail alasan pembatalan...
                                    </option>
                                    {activeCancelSub &&
                                      !reqBatalSubOptions.includes(
                                        activeCancelSub
                                      ) && (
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
                                    className="pointer-events-none absolute right-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-500"
                                    aria-hidden="true"
                                  />
                                </div>
                              )}
                            </div>
                          </td>

                          <td className="px-2.5 py-1.5 align-middle">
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
                              placeholder="Catatan singkat..."
                              maxLength={300}
                              className="h-8 w-full rounded-md border border-slate-200 bg-white px-2 text-xs font-medium text-slate-900 placeholder:text-slate-400 focus:border-[#00529B] focus:outline-none"
                            />
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>

            {/* ============================================================== */}
            {/* MOBILE VIEW (<lg): List Accordion Padat (~60px per baris)      */}
            {/* ============================================================== */}
            <div className="space-y-1.5 lg:hidden">
              <div className="flex items-center justify-between px-0.5 text-[11px]">
                <span className="font-semibold text-slate-500">
                  {visibleList.length} order • Tap baris untuk isi
                </span>
                <button
                  type="button"
                  onClick={() => {
                    setExpandAllMobile((prev) => !prev);
                    setExpandedId(null);
                  }}
                  className="inline-flex h-7 items-center rounded-md border border-slate-300 bg-white px-2 text-[11px] font-bold text-slate-700 active:bg-slate-100"
                >
                  {expandAllMobile ? "Ringkas" : "Buka Semua"}
                </button>
              </div>

              <div className="overflow-hidden rounded-xl border border-slate-200 bg-white divide-y divide-slate-200">
                {visibleList.map((ticket) => {
                  const localDraft = drafts[ticket.id];
                  const sent = isTicketSent(ticket);
                  const done = isTicketDone(ticket.status);
                  const picProgress = resolvePicProgressForAc(
                    ticket,
                    workflowNodes
                  );
                  const hasOverlaidPic =
                    !localDraft?.category.trim() &&
                    Boolean(picProgress && picProgress.state !== "WAITING");
                  const needsPicFollowup = Boolean(picProgress?.needsAcAction);
                  const hasLocalFill = Boolean(localDraft?.category.trim());

                  const savedDraft = extractTokoSavedDraft(ticket);
                  const activeCategory =
                    localDraft?.category ?? savedDraft.category;
                  const activeCancelSub =
                    localDraft?.cancelSubCategory ??
                    savedDraft.cancelSubCategory;
                  const activeNote =
                    localDraft !== undefined
                      ? localDraft.note
                      : savedDraft.note;
                  const isCancelOrderSelected =
                    isGenericPembatalanGrouping(activeCategory);
                  const missingCancelSub =
                    isCancelOrderSelected && !activeCancelSub.trim();
                  const isSavedTokoReqBatal =
                    !hasLocalFill && isTokoReqBatalPendingAc(ticket);

                  const isExpanded =
                    expandAllMobile || expandedId === ticket.id;

                  const statusPill = hasLocalFill
                    ? missingCancelSub
                      ? {
                          label: "Detail Batal!",
                          cls: "bg-[#E31E24] text-white",
                        }
                      : {
                          label: "Siap Kirim",
                          cls: "bg-blue-100 text-[#00529B]",
                        }
                    : isSavedTokoReqBatal
                      ? {
                          label: "Req Batal → AC",
                          cls: "bg-amber-100 text-amber-900",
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
                                cls: "bg-amber-100 text-amber-900",
                              };

                  const daySlaVal =
                    typeof ticket.day_sla === "number" && ticket.day_sla >= 1
                      ? ticket.day_sla
                      : computeTempadDaySla(
                          ticket.tanggal,
                          ticket.shipment,
                          ticket.ship_date,
                          ticket.order_type
                        );
                  const compactSla =
                    daySlaVal !== null && daySlaVal >= 1
                      ? `⚠️ ${daySlaVal} Hari`
                      : formatCompactSla(ticket.sla);
                  const isDaySlaBadge = daySlaVal !== null && daySlaVal >= 1;
                  const displayJam = formatJamColon(
                    ticket.last_jam ?? ticket.jam
                  );

                  const baseChoices =
                    activeCategory && !groupingOptions.includes(activeCategory)
                      ? [activeCategory, ...groupingOptions]
                      : groupingOptions;

                  const leftBorderCls = missingCancelSub
                    ? "border-l-[3.5px] border-l-[#E31E24]"
                    : hasLocalFill
                      ? "border-l-[3.5px] border-l-[#00529B]"
                      : needsPicFollowup
                        ? "border-l-[3.5px] border-l-orange-500"
                        : isSavedTokoReqBatal
                          ? "border-l-[3.5px] border-l-amber-500"
                          : sent || done
                            ? "border-l-[3.5px] border-l-[#107C41]"
                            : "border-l-[3.5px] border-l-transparent";

                  const previewReason = activeCategory
                    ? isCancelOrderSelected && activeCancelSub
                      ? `Batal: ${activeCancelSub}`
                      : activeCategory
                    : null;

                  return (
                    <article
                      key={ticket.id}
                      className={`${leftBorderCls} ${
                        hasLocalFill ? "bg-blue-50/35" : "bg-white"
                      }`}
                    >
                      {/* Baris Ringkas (~58px) — Tap untuk buka form isi */}
                      <button
                        type="button"
                        onClick={() => toggleMobileRow(ticket.id)}
                        aria-expanded={isExpanded}
                        className="flex w-full items-center justify-between gap-2 px-3 py-2.5 text-left active:bg-slate-50"
                      >
                        <div className="min-w-0 flex-1">
                          {/* Line 1: Shipment + Tipe | Jam + SLA */}
                          <div className="flex items-center justify-between gap-1.5">
                            <div className="flex min-w-0 items-center gap-1.5">
                              <span className="truncate font-mono text-[12.5px] font-extrabold tracking-tight text-slate-900">
                                {ticket.shipment}
                              </span>
                              <span className="shrink-0 rounded bg-slate-100 px-1 py-0.25 text-[9.5px] font-bold text-slate-600">
                                {ticket.tipe}
                              </span>
                              {isTagiOrderType(ticket.order_type) && (
                                <span
                                  title="Order Type: TAG I"
                                  className="inline-flex shrink-0 -rotate-1 items-center rounded border border-indigo-900 bg-indigo-600 px-1 py-0.25 text-[9px] font-black tracking-wide text-white"
                                >
                                  TAG I
                                </span>
                              )}
                            </div>

                            <div className="flex shrink-0 items-center gap-1">
                              <span className="font-mono text-[11px] font-bold tabular-nums text-slate-500">
                                {displayJam}
                              </span>
                              {compactSla && (
                                <span
                                  className={`inline-flex rounded px-1.5 py-0.5 font-mono text-[10px] font-extrabold tabular-nums whitespace-nowrap ${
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

                          {/* Line 2: Konsumen + Ringkasan Alasan/Status */}
                          <div className="mt-1 flex items-center justify-between gap-2">
                            <p className="min-w-0 truncate text-xs font-semibold text-slate-700">
                              {ticket.nama_konsumen || "-"}
                              {previewReason && (
                                <span className="ml-1.5 font-bold text-[#00529B]">
                                  • {previewReason}
                                </span>
                              )}
                            </p>
                            <span
                              className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] font-extrabold ${statusPill.cls}`}
                            >
                              {statusPill.label}
                            </span>
                          </div>
                        </div>

                        <ChevronDown
                          className={`h-4 w-4 shrink-0 text-slate-400 transition-transform ${
                            isExpanded ? "rotate-180 text-[#00529B]" : ""
                          }`}
                          aria-hidden="true"
                        />
                      </button>

                      {/* Drawer Inline Kompak saat Baris Dibuka */}
                      {isExpanded && (
                        <div className="space-y-2 border-t border-slate-100 bg-slate-50/80 px-3 py-2.5">
                          <div className="flex items-center justify-between gap-2">
                            <span className="truncate text-[11px] font-bold text-slate-600">
                              Konsumen: {ticket.nama_konsumen || "-"}
                            </span>
                            <button
                              type="button"
                              onClick={() => copyShipment(ticket)}
                              className="inline-flex h-7 shrink-0 items-center gap-1 rounded-md border border-slate-300 bg-white px-2 text-[11px] font-bold text-slate-700 active:bg-slate-100"
                            >
                              {copiedId === ticket.id ? (
                                <>
                                  <Check
                                    className="h-3 w-3 text-emerald-600"
                                    aria-hidden="true"
                                  />
                                  <span>Tersalin</span>
                                </>
                              ) : (
                                <>
                                  <Copy
                                    className="h-3 w-3 text-slate-400"
                                    aria-hidden="true"
                                  />
                                  <span>Salin No.</span>
                                </>
                              )}
                            </button>
                          </div>

                          {needsPicFollowup && picProgress && (
                            <div className="flex items-start gap-1.5 rounded-lg border border-orange-300 bg-orange-50 px-2.5 py-1.5 text-[11px] font-bold text-orange-950">
                              <AlertCircle
                                className="mt-0.5 h-3.5 w-3.5 shrink-0 text-orange-600"
                                aria-hidden="true"
                              />
                              <span className="leading-snug">
                                Feedback PIC HO: {picProgress.label}
                                {picProgress.picName
                                  ? ` (${picProgress.picName})`
                                  : ""}{" "}
                                — koordinasikan dengan AC.
                              </span>
                            </div>
                          )}

                          {/* Native Select Alasan (44px tap target, tanpa nutup scroll) */}
                          <div>
                            <label
                              htmlFor={`toko-mobile-cat-${ticket.id}`}
                              className="mb-1 block text-[10.5px] font-extrabold uppercase tracking-wide text-slate-500"
                            >
                              Alasan Keterlambatan
                            </label>
                            <div className="relative">
                              <select
                                id={`toko-mobile-cat-${ticket.id}`}
                                value={activeCategory}
                                onChange={(e) =>
                                  updateOrderDraft(ticket, {
                                    category: e.target.value,
                                  })
                                }
                                className={`h-11 w-full appearance-none rounded-lg border pl-3 pr-9 text-xs font-bold focus:outline-none focus:ring-2 ${
                                  activeCategory
                                    ? "border-[#00529B]/60 bg-white text-slate-900 focus:border-[#00529B] focus:ring-[#00529B]/15"
                                    : "border-slate-300 bg-white text-slate-600 focus:border-[#00529B] focus:ring-[#00529B]/15"
                                }`}
                              >
                                <option value="">
                                  -- Pilih alasan keterlambatan --
                                </option>
                                {baseChoices.map((label) => (
                                  <option key={label} value={label}>
                                    {label}
                                  </option>
                                ))}
                              </select>
                              <ChevronDown
                                className="pointer-events-none absolute right-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400"
                                aria-hidden="true"
                              />
                            </div>
                          </div>

                          {/* Mandatory Sub-Dropdown saat Anak Toko memilih "Pembatalan Order" */}
                          {isCancelOrderSelected && (
                            <div
                              className={`space-y-1.5 rounded-lg border p-2 ${
                                missingCancelSub
                                  ? "border-red-300 bg-red-50"
                                  : "border-amber-300 bg-amber-50"
                              }`}
                            >
                              <div className="flex items-center justify-between gap-2">
                                <label
                                  htmlFor={`toko-cancel-sub-${ticket.id}`}
                                  className="text-[10.5px] font-extrabold uppercase tracking-wide text-slate-800"
                                >
                                  Detail Alasan Pembatalan
                                </label>
                                <span
                                  className={`rounded px-1.5 py-0.5 text-[9.5px] font-extrabold ${
                                    missingCancelSub
                                      ? "bg-[#E31E24] text-white"
                                      : "bg-amber-200 text-amber-950"
                                  }`}
                                >
                                  WAJIB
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
                                  className={`h-11 w-full appearance-none rounded-lg border bg-white pl-3 pr-9 text-xs font-bold focus:outline-none focus:ring-2 ${
                                    missingCancelSub
                                      ? "border-[#E31E24] text-red-700 focus:ring-red-200"
                                      : "border-amber-400 text-slate-900 focus:border-[#00529B] focus:ring-[#00529B]/15"
                                  }`}
                                >
                                  <option value="">
                                    -- Pilih kategori pembatalan --
                                  </option>
                                  {activeCancelSub &&
                                    !reqBatalSubOptions.includes(
                                      activeCancelSub
                                    ) && (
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
                                  className="pointer-events-none absolute right-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-500"
                                  aria-hidden="true"
                                />
                              </div>

                              <p className="text-[10.5px] font-semibold leading-snug text-amber-950/90">
                                Order otomatis naik ke posisi teratas AC/AM untuk validasi bukti.
                              </p>
                            </div>
                          )}

                          {/* Optional Note */}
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
                            className="h-10 w-full rounded-lg border border-slate-300 bg-white px-3 text-xs font-medium text-slate-900 placeholder:text-slate-400 focus:border-[#00529B] focus:outline-none"
                          />
                        </div>
                      )}
                    </article>
                  );
                })}
              </div>
            </div>
          </>
        )}

        {errorMsg && (
          <div
            role="alert"
            className="flex items-start gap-2 rounded-xl border border-red-200 bg-red-50 px-3 py-2.5 text-xs font-bold text-red-700"
          >
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
            <span>{errorMsg}</span>
          </div>
        )}
      </form>

      {/* Sticky Bottom Action Bar (Matte — Lebar Penuh HP & Desktop) */}
      <div className="safe-bottom-bar fixed inset-x-0 bottom-0 z-30 border-t border-slate-200 bg-white pt-2">
        <div className="mx-auto flex max-w-6xl items-center justify-between gap-3 px-2.5 sm:px-4">
          <div className="hidden text-xs font-semibold text-slate-600 lg:block">
            {readyToSendTickets.length > 0 ? (
              <span>
                <strong className="font-mono text-[#00529B]">
                  {readyToSendTickets.length}
                </strong>{" "}
                order siap dikirim ke SistemSAPA
              </span>
            ) : (
              <span>
                Pilih alasan langsung di kolom tabel, lalu klik kirim.
              </span>
            )}
          </div>

          <button
            type="submit"
            form="toko-report-form"
            disabled={saving || loading || readyToSendTickets.length === 0}
            className="flex h-12 w-full items-center justify-center gap-2 rounded-xl bg-[#00529B] px-5 text-sm font-extrabold text-white transition hover:bg-[#003F7D] active:scale-[0.99] disabled:bg-slate-200 disabled:text-slate-500 lg:h-10 lg:w-auto lg:min-w-[240px]"
          >
            {saving ? (
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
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
