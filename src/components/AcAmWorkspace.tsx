"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  ArrowDown,
  ArrowUp,
  Calendar,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Columns3,
  Download,
  Eye,
  EyeOff,
  Info,
  Lock,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Smartphone,
  Store,
  Table2,
  WrapText,
  X,
} from "lucide-react";
import { AcAmMobileCards } from "@/components/AcAmMobileCards";
import { AcAmPresenceTracker } from "@/components/AcAmPresenceTracker";
import {
  AcAmSpreadsheet,
  type AcSpreadsheetSavePayload,
} from "@/components/AcAmSpreadsheet";
import {
  AddAcTicketModal,
  type ManualTicketDraftForProof,
} from "@/components/AddAcTicketModal";
import {
  type SavedProofMeta,
  type SaveProofRequestPayload,
} from "@/components/ProofAuthorizationDrawer";
import { AcStoreSummaryList } from "@/components/AcStoreSummaryList";
import { PicContactDirectory } from "@/components/PicContactDirectory";
import {
  isTokoReqBatalPendingAc,
  isTrackableAcPengajuan,
  parseTicketToAcSpreadsheet,
  REQ_BATAL_INFO_TEXT,
  resolvePicProgressForAc,
} from "@/lib/ac-am-status";
import { getWibTimeTag } from "@/lib/date";
import { readDeviceCache, writeDeviceCache } from "@/lib/device-cache";
import {
  DEFAULT_SHEET_LAYOUT,
  readSheetLayoutPrefs,
  saveSheetLayoutPrefs,
  SHEET_COLUMN_MAP,
  type SheetColumnId,
  type SheetDensity,
  type SheetLayoutPrefs,
} from "@/lib/sheet-layout";
import { isTicketDone } from "@/lib/utils";
import type {
  AcStoreSummaryItem,
  DropdownOptionItem,
  MonitoringTicket,
  PublicWorkflowNode,
  SupervisorSession,
} from "@/types/database";

const AC_OPTIONS_CACHE_KEY = "tempad_sapa_ac_options_v2";
const AC_VIEW_LAYOUT_STORAGE_KEY = "tempad_sapa_ac_view_layout_v1";
const AC_OPTIONS_TTL_MS = 30 * 60 * 1000;
const AC_SUMMARY_TTL_MS = 5 * 60 * 1000;

type AcViewLayout = "MOBILE_CARDS" | "SPREADSHEET";

interface AcSummaryCachePayload {
  stores?: AcStoreSummaryItem[];
  tickets?: MonitoringTicket[];
  proofsByKey?: Record<string, SavedProofMeta>;
  googleDriveReady?: boolean;
  totalSupervisedStores?: number;
  latestAvailableDate?: string | null;
  yesterdayTanggal?: string | null;
  hiddenSampaiTujuanCount?: number;
}

function getAcSummaryCacheKey(
  session: SupervisorSession,
  targetDate: string,
  includeSampaiTujuan: boolean
): string {
  return `tempad:ac:v3:${session.role}:${session.cabang}:${session.supervisor_name}:${targetDate}:${includeSampaiTujuan ? "all" : "nosampai"}:with-yesterday`;
}

interface AcOptionsState {
  grouping: DropdownOptionItem[];
  alasan_req_batal: DropdownOptionItem[];
  workflowNodes: PublicWorkflowNode[];
}

const EMPTY_AC_OPTIONS: AcOptionsState = {
  grouping: [],
  alasan_req_batal: [],
  workflowNodes: [],
};

type QuickStatusFilter =
  | "ALL"
  | "REQ_TOKO"
  | "BELUM"
  | "BUTUH_TINDAKAN"
  | "PENGAJUAN"
  | "REQ_BATAL"
  | "KIRIM"
  | "SELESAI_PIC"
  | "KEMARIN";

interface AcAmWorkspaceProps {
  session: SupervisorSession;
  initialDate: string;
}

function escapeCsvCell(val: string): string {
  if (/[",\n\r]/.test(val)) {
    return `"${val.replace(/"/g, '""')}"`;
  }
  return val;
}

export function AcAmWorkspace({ session, initialDate }: AcAmWorkspaceProps) {
  const [tanggal, setTanggal] = useState(initialDate);
  const showSampaiTujuan = true;
  const [showCompletedOrders, setShowCompletedOrders] = useState(false);
  const [showCompletedStores, setShowCompletedStores] = useState(false);
  const [activeTab, setActiveTab] = useState<"SPREADSHEET" | "STORES">(
    "SPREADSHEET"
  );
  const [viewLayout, setViewLayout] = useState<AcViewLayout>("SPREADSHEET");
  const manualViewLayoutRef = useRef(false);
  const [selectedStoreCode, setSelectedStoreCode] = useState("");
  const [quickFilter, setQuickFilter] = useState<QuickStatusFilter>("ALL");
  const [searchQuery, setSearchQuery] = useState("");

  // Customizable spreadsheet cell layout state (persisted in localStorage)
  const [layoutPrefs, setLayoutPrefs] =
    useState<SheetLayoutPrefs>(DEFAULT_SHEET_LAYOUT);
  const [showLayoutPanel, setShowLayoutPanel] = useState(false);
  const [showAddTicketModal, setShowAddTicketModal] = useState(false);
  const [pendingAutoProofDraft, setPendingAutoProofDraft] =
    useState<ManualTicketDraftForProof | null>(null);

  const [stores, setStores] = useState<AcStoreSummaryItem[]>([]);
  const [tickets, setTickets] = useState<MonitoringTicket[]>([]);
  const [proofsByKey, setProofsByKey] = useState<Record<string, SavedProofMeta>>(
    {}
  );
  const [googleDriveReady, setGoogleDriveReady] = useState(true);
  const [totalSupervisedStores, setTotalSupervisedStores] = useState(0);
  const [latestAvailableDate, setLatestAvailableDate] = useState<string | null>(
    null
  );
  const [options, setOptions] = useState<AcOptionsState>(EMPTY_AC_OPTIONS);

  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [lastLoadedLabel, setLastLoadedLabel] = useState("");
  const [toastMsg, setToastMsg] = useState<string | null>(null);

  const lastFocusRefreshRef = useRef<number>(0);

  // Hydrate saved spreadsheet column/cell layout + auto-detect mobile HP layout
  useEffect(() => {
    const mq = window.matchMedia("(max-width: 767px)");
    const id = setTimeout(() => {
      setLayoutPrefs(readSheetLayoutPrefs());
      try {
        const saved = window.localStorage.getItem(AC_VIEW_LAYOUT_STORAGE_KEY);
        if (saved === "MOBILE_CARDS" || saved === "SPREADSHEET") {
          manualViewLayoutRef.current = true;
          setViewLayout(saved);
          return;
        }
      } catch {
        // ignore storage errors
      }
      setViewLayout(mq.matches ? "MOBILE_CARDS" : "SPREADSHEET");
    }, 0);

    const handleMediaChange = (e: MediaQueryListEvent) => {
      if (!manualViewLayoutRef.current) {
        setViewLayout(e.matches ? "MOBILE_CARDS" : "SPREADSHEET");
      }
    };
    mq.addEventListener("change", handleMediaChange);
    return () => {
      clearTimeout(id);
      mq.removeEventListener("change", handleMediaChange);
    };
  }, []);

  const handleChangeViewLayout = useCallback((next: AcViewLayout) => {
    manualViewLayoutRef.current = true;
    setViewLayout(next);
    try {
      window.localStorage.setItem(AC_VIEW_LAYOUT_STORAGE_KEY, next);
    } catch {
      // ignore storage errors
    }
  }, []);

  const updateLayoutPrefs = useCallback(
    (updater: (prev: SheetLayoutPrefs) => SheetLayoutPrefs) => {
      setLayoutPrefs((prev) => {
        const next = updater(prev);
        saveSheetLayoutPrefs(next);
        return next;
      });
    },
    []
  );

  // Close layout drawer on Escape
  useEffect(() => {
    if (!showLayoutPanel) return;
    function handleEsc(e: KeyboardEvent) {
      if (e.key === "Escape") setShowLayoutPanel(false);
    }
    document.addEventListener("keydown", handleEsc);
    return () => document.removeEventListener("keydown", handleEsc);
  }, [showLayoutPanel]);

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
    fetch("/api/options", { cache: "no-cache" })
      .then((res) => res.json())
      .then((data) => {
        if (active && data.ok && data.options) {
          const nextOpts: AcOptionsState = {
            grouping: data.options.grouping ?? [],
            alasan_req_batal: data.options.alasan_req_batal ?? [],
            workflowNodes: Array.isArray(data.workflowNodes)
              ? data.workflowNodes
              : [],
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
    async (
      targetDate: string,
      includeSampaiTujuan: boolean,
      forceFresh = false,
      externalSignal?: AbortSignal
    ) => {
      const params = new URLSearchParams({
        tanggal: targetDate,
        showSampaiTujuan: includeSampaiTujuan ? "1" : "0",
        includeYesterday: "1",
      });
      if (forceFresh) {
        params.set("fresh", "1");
      }
      const url = `/api/ac-am/summary?${params.toString()}`;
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
        }, 10_000);
        const onExternalAbort = () => ctrl.abort();
        externalSignal?.addEventListener("abort", onExternalAbort, { once: true });

        try {
          const res = await fetch(url, {
            cache: "no-cache",
            signal: ctrl.signal,
          });
          const data = await res.json().catch(() => ({}));
          if (res.ok && data.ok) {
            return data as AcSummaryCachePayload;
          }
          const msg = data.error || "Gagal memuat data supervisi.";
          const retryable =
            attempt === 0 &&
            (res.status === 503 ||
              res.status === 502 ||
              res.status === 504 ||
              /pool timed out|padat|sibuk|timed out/i.test(String(msg)));
          if (retryable) {
            await new Promise((r) => setTimeout(r, 800));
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
                "Koneksi ke server melebihi batas waktu (10 detik). Klik Muat Ulang untuk mencoba lagi."
              )
            : err instanceof Error
              ? err
              : new Error("Gagal memuat data supervisi.");
          if (
            attempt === 0 &&
            (isTimeout ||
              /fetch|network|pool timed out|padat|timed out/i.test(lastErr.message))
          ) {
            await new Promise((r) => setTimeout(r, 800));
            continue;
          }
          throw lastErr;
        } finally {
          window.clearTimeout(timerId);
          externalSignal?.removeEventListener("abort", onExternalAbort);
        }
      }
      throw lastErr ?? new Error("Gagal memuat data supervisi.");
    },
    []
  );

  const loadSummary = useCallback(
    async (
      targetDate: string,
      includeSampaiTujuan: boolean,
      forceFresh = true
    ) => {
      const hasData = stores.length > 0 || tickets.length > 0;
      if (hasData) setRefreshing(true);
      else setLoading(true);
      setErrorMsg(null);
      try {
        const data = await fetchSummaryData(
          targetDate,
          includeSampaiTujuan,
          forceFresh
        );
        setStores(data.stores ?? []);
        setTickets(data.tickets ?? []);
        setProofsByKey(data.proofsByKey ?? {});
        if (typeof data.googleDriveReady === "boolean") {
          setGoogleDriveReady(data.googleDriveReady);
        }
        setTotalSupervisedStores(data.totalSupervisedStores ?? 0);
        setLatestAvailableDate(data.latestAvailableDate ?? null);
        setLastLoadedLabel(getWibTimeTag());
        writeDeviceCache<AcSummaryCachePayload>(
          getAcSummaryCacheKey(session, targetDate, includeSampaiTujuan),
          {
            stores: data.stores ?? [],
            tickets: data.tickets ?? [],
            proofsByKey: data.proofsByKey ?? {},
            googleDriveReady: data.googleDriveReady,
            totalSupervisedStores: data.totalSupervisedStores ?? 0,
            latestAvailableDate: data.latestAvailableDate ?? null,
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

  const sessionRole = session.role;
  const sessionCabang = session.cabang;
  const sessionSupervisorName = session.supervisor_name;

  useEffect(() => {
    let active = true;
    const ctrl = new AbortController();
    const stableSession: SupervisorSession = {
      role: sessionRole,
      cabang: sessionCabang,
      supervisor_name: sessionSupervisorName,
    };
    const cacheKey = getAcSummaryCacheKey(
      stableSession,
      tanggal,
      showSampaiTujuan
    );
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
        setProofsByKey(cached.proofsByKey ?? {});
        if (typeof cached.googleDriveReady === "boolean") {
          setGoogleDriveReady(cached.googleDriveReady);
        }
        setTotalSupervisedStores(cached.totalSupervisedStores ?? 0);
        setLatestAvailableDate(cached.latestAvailableDate ?? null);
        setErrorMsg(null);
        setLoading(false);
        setRefreshing(true);
      }
    });

    fetchSummaryData(tanggal, showSampaiTujuan, false, ctrl.signal)
      .then((data) => {
        if (!active) return;
        setStores(data.stores ?? []);
        setTickets(data.tickets ?? []);
        setProofsByKey(data.proofsByKey ?? {});
        if (typeof data.googleDriveReady === "boolean") {
          setGoogleDriveReady(data.googleDriveReady);
        }
        setTotalSupervisedStores(data.totalSupervisedStores ?? 0);
        setLatestAvailableDate(data.latestAvailableDate ?? null);
        setErrorMsg(null);
        setLastLoadedLabel(getWibTimeTag());
        writeDeviceCache<AcSummaryCachePayload>(cacheKey, {
          stores: data.stores ?? [],
          tickets: data.tickets ?? [],
          proofsByKey: data.proofsByKey ?? {},
          googleDriveReady: data.googleDriveReady,
          totalSupervisedStores: data.totalSupervisedStores ?? 0,
          latestAvailableDate: data.latestAvailableDate ?? null,
        });
      })
      .catch((err) => {
        if (!active) return;
        if (err instanceof DOMException && err.name === "AbortError") return;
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
      ctrl.abort();
    };
  }, [
    tanggal,
    showSampaiTujuan,
    sessionRole,
    sessionCabang,
    sessionSupervisorName,
    fetchSummaryData,
  ]);

  useEffect(() => {
    function handleFocus() {
      const now = Date.now();
      if (now - lastFocusRefreshRef.current > 60_000) {
        lastFocusRefreshRef.current = now;
        loadSummary(tanggal, showSampaiTujuan, false);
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
        } else if (isTicketDone(t.status)) {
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
      row.id === updated.id ||
      (row.tanggal === updated.tanggal &&
        row.shipment === updated.shipment &&
        row.tipe === updated.tipe)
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
      }
    );
    showToast(`${updated.shipment} tersimpan ke SistemSAPA!`);
  }

  function handleManualTicketCreated(
    created: MonitoringTicket,
    reqBatalDraft?: ManualTicketDraftForProof
  ) {
    const nextTickets = [created, ...tickets];
    const nextStores = computeUpdatedStoreAggregates(stores, nextTickets);
    setTickets(nextTickets);
    setStores(nextStores);
    setActiveTab("SPREADSHEET");
    setQuickFilter("ALL");
    if (isTicketDone(created.status)) {
      setShowCompletedOrders(true);
    }
    if (
      selectedStoreCode &&
      (created.kode_toko ?? "").toUpperCase() !== selectedStoreCode.toUpperCase()
    ) {
      setSelectedStoreCode("");
    }
    writeDeviceCache<AcSummaryCachePayload>(
      getAcSummaryCacheKey(session, tanggal, showSampaiTujuan),
      {
        stores: nextStores,
        tickets: nextTickets,
        proofsByKey,
        googleDriveReady,
        totalSupervisedStores,
        latestAvailableDate,
      }
    );
    if (reqBatalDraft) {
      setPendingAutoProofDraft(reqBatalDraft);
      showToast(
        `Baris ${created.shipment} ditambahkan! Lengkapi Bukti/Otorisasi untuk REQ BATAL.`
      );
    } else {
      showToast(`Baris ${created.shipment} berhasil ditambahkan!`);
    }
  }

  async function handleSaveProof(
    ticket: MonitoringTicket,
    payload: SaveProofRequestPayload
  ): Promise<SavedProofMeta> {
    const res = await fetch(`/api/tickets/${ticket.id}/proof`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    if (!res.ok || !data.ok || !data.proof) {
      throw new Error(data.error || "Gagal menyimpan bukti ke Google Drive.");
    }
    const saved = data.proof as SavedProofMeta;
    const key =
      typeof data.key === "string"
        ? data.key
        : `${ticket.tanggal}|${ticket.tipe}|${ticket.shipment}`;
    setProofsByKey((prev) => ({ ...prev, [key]: saved }));

    if (payload.imageBase64) {
      const scCount = saved.driveShortcutPaths?.length ?? 0;
      showToast(
        `Bukti ${ticket.shipment} tersimpan di Google Drive (+${scCount} pintasan)!`
      );
    } else if (payload.approvedWithoutImage) {
      showToast(`Persetujuan otorisasi ${ticket.shipment} tersimpan.`);
    } else {
      showToast(`Status bukti ${ticket.shipment} diperbarui.`);
    }
    return saved;
  }

  const counts = useMemo(() => {
    let belum = 0;
    let reqToko = 0;
    let butuhTindakan = 0;
    let selesaiPic = 0;
    let pengajuan = 0;
    let reqBatal = 0;
    let kirim = 0;
    let kemarin = 0;
    for (const t of tickets) {
      if (t.tanggal && t.tanggal < tanggal) kemarin += 1;
      if (isTokoReqBatalPendingAc(t)) reqToko += 1;
      if (isTrackableAcPengajuan(t)) pengajuan += 1;
      const picProgress = resolvePicProgressForAc(t, options.workflowNodes);
      if (picProgress?.needsAcAction) butuhTindakan += 1;
      else if (picProgress?.state === "DONE") selesaiPic += 1;
      const parsed = parseTicketToAcSpreadsheet(t);
      if (!parsed.statusPesanan) belum += 1;
      else if (parsed.statusPesanan === "REQ BATAL") reqBatal += 1;
      else if (
        parsed.statusPesanan === "AKAN DIKIRIM" ||
        parsed.statusPesanan === "SELESAI KIRIM" ||
        parsed.statusPesanan === "SUDAH DIKIRIM"
      ) {
        kirim += 1;
      }
    }
    return {
      total: tickets.length,
      reqToko,
      belum,
      butuhTindakan,
      selesaiPic,
      pengajuan,
      reqBatal,
      kirim,
      kemarin,
    };
  }, [tickets, tanggal, options.workflowNodes]);

  const pendingStoreCount = useMemo(
    () => stores.filter((s) => s.total_active > 0).length,
    [stores]
  );

  const filteredTickets = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const list = tickets.filter((t) => {
      if (
        selectedStoreCode &&
        (t.kode_toko ?? "").toUpperCase() !== selectedStoreCode
      ) {
        return false;
      }

      if (quickFilter === "REQ_TOKO" && !isTokoReqBatalPendingAc(t)) {
        return false;
      }
      if (quickFilter === "KEMARIN" && !(t.tanggal && t.tanggal < tanggal)) {
        return false;
      }
      if (quickFilter === "PENGAJUAN" && !isTrackableAcPengajuan(t)) {
        return false;
      }
      if (quickFilter === "BUTUH_TINDAKAN") {
        const picProgress = resolvePicProgressForAc(t, options.workflowNodes);
        if (!picProgress?.needsAcAction) return false;
      }
      if (quickFilter === "SELESAI_PIC") {
        const picProgress = resolvePicProgressForAc(t, options.workflowNodes);
        if (picProgress?.state !== "DONE") return false;
      }
      const parsed = parseTicketToAcSpreadsheet(t);
      if (quickFilter === "BELUM" && parsed.statusPesanan !== "") return false;
      if (quickFilter === "REQ_BATAL" && parsed.statusPesanan !== "REQ BATAL") {
        return false;
      }
      if (
        quickFilter === "KIRIM" &&
        parsed.statusPesanan !== "AKAN DIKIRIM" &&
        parsed.statusPesanan !== "SELESAI KIRIM" &&
        parsed.statusPesanan !== "SUDAH DIKIRIM"
      ) {
        return false;
      }

      if (q) {
        const hay =
          `${t.kode_toko ?? ""} ${t.nama_toko ?? ""} ${t.shipment} ${t.nama_konsumen ?? ""} ${t.kendala ?? ""} ${t.grouping ?? ""}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    // Taruh pesanan yang Anak Toko isi alasan "Pembatalan Order" di posisi PALING ATAS
    return [...list].sort((a, b) => {
      const aToko = isTokoReqBatalPendingAc(a) ? 0 : 1;
      const bToko = isTokoReqBatalPendingAc(b) ? 0 : 1;
      return aToko - bToko;
    });
  }, [tickets, selectedStoreCode, quickFilter, searchQuery, tanggal, options.workflowNodes]);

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

  const isTicketCompletedForAc = useCallback(
    (t: MonitoringTicket) => {
      // Permintaan pembatalan dari Anak Toko selalu tampil di posisi atas daftar aktif AC/AM
      // agar AC/AM bisa langsung validasi Bukti / Otorisasi (jika tidak divalidasi, di DB tetap Selesai).
      if (isTokoReqBatalPendingAc(t)) return false;
      const picProgress = resolvePicProgressForAc(t, options.workflowNodes);
      // Pesanan yang masih butuh tindak lanjut AC/Toko (POD terkunci, ditolak, eskalasi)
      // tidak boleh disembunyikan di lipatan selesai.
      if (picProgress?.needsAcAction) return false;
      if (picProgress?.state === "DONE") return true;
      if (isTicketDone(t.status)) return true;
      // Pesanan yang sudah diisi/dikonfirmasi oleh AC, AM, atau Anak Toko langsung disembunyikan dari daftar pending aktif
      // agar SLA lamanya tidak tampil lagi (tetap bisa dilihat/diubah lewat tombol Tampilkan di bawah).
      const upd = (t.updated_by ?? "").trim().toUpperCase();
      if (
        upd.startsWith("AC:") ||
        upd.startsWith("AM:") ||
        upd.startsWith("TOKO:")
      ) {
        return true;
      }
      const parsed = parseTicketToAcSpreadsheet(t);
      return Boolean(parsed.statusPesanan);
    },
    [options.workflowNodes]
  );

  const activeFilteredTickets = useMemo(() => {
    // Jika AC mengklik tab filter spesifik (REQ Toko / Butuh Tindakan / Pengajuan / Batal / Kirim / Selesai PIC),
    // tampilkan langsung tanpa melipat ke bagian selesai.
    if (
      quickFilter === "REQ_TOKO" ||
      quickFilter === "BUTUH_TINDAKAN" ||
      quickFilter === "SELESAI_PIC" ||
      quickFilter === "PENGAJUAN" ||
      quickFilter === "REQ_BATAL" ||
      quickFilter === "KIRIM"
    ) {
      return filteredTickets;
    }
    return filteredTickets.filter((t) => !isTicketCompletedForAc(t));
  }, [filteredTickets, quickFilter, isTicketCompletedForAc]);

  const completedFilteredTickets = useMemo(() => {
    if (
      quickFilter === "REQ_TOKO" ||
      quickFilter === "BUTUH_TINDAKAN" ||
      quickFilter === "SELESAI_PIC" ||
      quickFilter === "PENGAJUAN" ||
      quickFilter === "REQ_BATAL" ||
      quickFilter === "KIRIM"
    ) {
      return [];
    }
    return filteredTickets.filter((t) => isTicketCompletedForAc(t));
  }, [filteredTickets, quickFilter, isTicketCompletedForAc]);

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

  // Column customization actions
  function toggleColumnVisible(colId: SheetColumnId) {
    updateLayoutPrefs((prev) => {
      const hidden = new Set(prev.hidden);
      if (hidden.has(colId)) {
        hidden.delete(colId);
      } else {
        const visibleCount = prev.order.length - hidden.size;
        if (visibleCount <= 2) return prev; // sisakan minimal 2 kolom
        hidden.add(colId);
      }
      return { ...prev, hidden: Array.from(hidden) };
    });
  }

  function moveColumn(colId: SheetColumnId, direction: -1 | 1) {
    updateLayoutPrefs((prev) => {
      const next = [...prev.order];
      const idx = next.indexOf(colId);
      const target = idx + direction;
      if (idx < 0 || target < 0 || target >= next.length) return prev;
      [next[idx], next[target]] = [next[target], next[idx]];
      return { ...prev, order: next };
    });
  }

  function handleExportCsv() {
    const hiddenSet = new Set(layoutPrefs.hidden);
    const cols = layoutPrefs.order.filter(
      (id) => !hiddenSet.has(id) && id !== "aksi"
    );
    const headers = cols.map((id) => SHEET_COLUMN_MAP[id].label);
    const rows = filteredTickets.map((t) => {
      const parsed = parseTicketToAcSpreadsheet(t);
      return cols.map((colId) => {
        switch (colId) {
          case "kode_toko":
            return t.kode_toko ?? "";
          case "nama_toko":
            return t.nama_toko ?? "";
          case "shipment":
            return t.shipment;
          case "nama_konsumen":
            return t.nama_konsumen ?? "";
          case "sla":
            return t.sla ?? "";
          case "status_pesanan": {
            const pic = resolvePicProgressForAc(t, options.workflowNodes);
            if (pic && pic.state !== "WAITING") {
              return parsed.statusPesanan
                ? `${pic.label} (AC: ${parsed.statusPesanan})`
                : pic.label;
            }
            return parsed.statusPesanan;
          }
          case "kategori_alasan":
            return parsed.kategoriAlasan;
          case "bukti_otorisasi":
            return parsed.statusPesanan === "REQ BATAL"
              ? "Otorisasi AC/AM"
              : "";
          case "deskripsi":
            return parsed.deskripsi;
          case "jam":
            return (t.last_jam ?? t.jam).replace(/\./g, ":");
          case "tipe":
            return t.tipe;
          case "info_toko":
            return [
              t.kondisi_motor ?? "",
              typeof t.jumlah_personil === "number"
                ? `${t.jumlah_personil} org`
                : "",
            ]
              .filter(Boolean)
              .join(" • ");
          case "status_order_pusat":
            return t.status_order_pusat ?? "";
          case "updated_by":
            return t.updated_by ?? t.status;
          default:
            return "";
        }
      });
    });

    const csvLines = [
      headers.map(escapeCsvCell).join(","),
      ...rows.map((r) => r.map(escapeCsvCell).join(",")),
    ];
    const blob = new Blob(["\uFEFF" + csvLines.join("\r\n")], {
      type: "text/csv;charset=utf-8;",
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `TemPad_${session.role}_${session.supervisor_name.replace(/\s+/g, "_")}_${tanggal}.csv`;
    a.click();
    URL.revokeObjectURL(url);
    showToast("CSV berhasil diunduh sesuai tata letak kolom Anda.");
  }

  const visibleColCount = layoutPrefs.order.length - layoutPrefs.hidden.length;

  return (
    <div className="flex flex-1 flex-col space-y-2.5 pb-20 sm:pb-2">
      <AcAmPresenceTracker session={session} tanggal={tanggal} />
      {toastMsg && (
        <div
          role="status"
          className="fixed bottom-20 right-4 z-50 flex items-center gap-2 rounded-xl bg-[#107C41] px-4 py-2.5 text-xs font-bold text-white shadow-lg sm:bottom-5 sm:right-5 sm:text-sm"
        >
          <CheckCircle2 className="h-4 w-4 shrink-0" aria-hidden="true" />
          <span>{toastMsg}</span>
        </div>
      )}

      {/* Workbook Container */}
      <div className="flex flex-1 flex-col overflow-hidden rounded-xl border border-slate-300 bg-white shadow-xs">
        {/* Toolbar Ringkas & Kompak untuk HP maupun Desktop */}
        <div className="border-b border-slate-200 bg-[#F8FAFC] px-2.5 py-2 sm:px-3">
          <div className="flex flex-col gap-1.5 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between sm:gap-2">
            {/* Baris 1 HP / Kiri Desktop: Tanggal + Toko + Cari */}
            <div className="flex flex-col gap-1.5 sm:flex-row sm:flex-wrap sm:items-center">
              <div
                className={
                  activeTab === "SPREADSHEET" && pendingStoreCount > 0
                    ? "grid grid-cols-2 gap-1.5 sm:flex sm:items-center"
                    : "flex items-center"
                }
              >
                <label className="inline-flex h-8 w-full min-w-0 items-center gap-1 rounded-lg border border-slate-300 bg-white px-2 text-xs font-semibold text-slate-800 sm:w-auto">
                  <Calendar
                    className="h-3.5 w-3.5 shrink-0 text-[#107C41]"
                    aria-hidden="true"
                  />
                  <input
                    type="date"
                    value={tanggal}
                    onChange={(e) => handleDateChange(e.target.value)}
                    className="min-w-0 flex-1 bg-transparent text-xs font-semibold text-slate-900 focus:outline-none"
                  />
                </label>

                {activeTab === "SPREADSHEET" && pendingStoreCount > 0 && (
                  <select
                    value={selectedStoreCode}
                    onChange={(e) => setSelectedStoreCode(e.target.value)}
                    aria-label="Filter Toko"
                    className="h-8 min-w-0 rounded-lg border border-slate-300 bg-white px-2 text-xs font-semibold text-slate-800 focus:border-[#1A73E8] focus:outline-none sm:max-w-[185px]"
                  >
                    <option value="">Semua Toko ({pendingStoreCount})</option>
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

              {/* Cari + Tambah Baris + Refresh HP sebaris */}
              <div className="flex items-center gap-1.5">
                <div className="relative min-w-0 flex-1 sm:w-52 sm:flex-none">
                  <Search
                    className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400"
                    aria-hidden="true"
                  />
                  <input
                    type="text"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    placeholder="Cari toko / shipment..."
                    aria-label="Cari toko, shipment, atau konsumen"
                    className="h-8 w-full rounded-lg border border-slate-300 bg-white pl-8 pr-2 text-xs font-medium text-slate-900 placeholder:text-slate-400 focus:border-[#1A73E8] focus:outline-none"
                  />
                </div>

                {/* Tombol Tambah Baris Manual */}
                <button
                  type="button"
                  onClick={() => setShowAddTicketModal(true)}
                  title="Tambah baris pesanan baru secara manual"
                  className="inline-flex h-8 shrink-0 items-center gap-1 rounded-lg bg-[#107C41] px-2.5 text-xs font-bold text-white shadow-2xs transition hover:bg-[#0B5A30]"
                >
                  <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>Tambah</span>
                </button>

                {/* Refresh cepat di ujung kanan pada HP */}
                <button
                  type="button"
                  onClick={() => loadSummary(tanggal, showSampaiTujuan)}
                  disabled={loading || refreshing}
                  aria-label="Muat ulang data"
                  className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-slate-300 bg-white text-slate-800 hover:bg-slate-100 disabled:opacity-60 sm:hidden"
                >
                  <RefreshCw
                    className={`h-3.5 w-3.5 text-[#107C41] ${loading || refreshing ? "animate-spin" : ""}`}
                    aria-hidden="true"
                  />
                </button>
              </div>
            </div>

            {/* Filter Status 1 Baris Scrollable di HP + Switcher Mode HP / Sheet */}
            <div className="flex flex-wrap items-center justify-between gap-1.5">
              {activeTab === "SPREADSHEET" && (
                <div className="flex min-w-0 flex-1 flex-nowrap items-center gap-1 overflow-x-auto sm:flex-none sm:flex-wrap">
                  {(
                    [
                      { id: "ALL", label: `Semua ${counts.total}`, alert: false },
                      ...(counts.reqToko > 0
                        ? [
                            {
                              id: "REQ_TOKO" as const,
                              label: `REQ Toko ${counts.reqToko}`,
                              alert: true,
                            },
                          ]
                        : []),
                      { id: "BELUM", label: `Belum ${counts.belum}`, alert: false },
                      ...(counts.butuhTindakan > 0
                        ? [
                            {
                              id: "BUTUH_TINDAKAN" as const,
                              label: `Butuh Tindakan ${counts.butuhTindakan}`,
                              alert: true,
                            },
                          ]
                        : []),
                      { id: "PENGAJUAN", label: `Pengajuan ${counts.pengajuan}`, alert: false },
                      { id: "REQ_BATAL", label: `Batal ${counts.reqBatal}`, alert: false },
                      { id: "KIRIM", label: `Kirim ${counts.kirim}`, alert: false },
                      ...(counts.kemarin > 0
                        ? [
                            {
                              id: "KEMARIN" as const,
                              label: `Kemarin ${counts.kemarin}`,
                              alert: false,
                            },
                          ]
                        : []),
                    ] as const
                  ).map((chip) => (
                    <button
                      key={chip.id}
                      type="button"
                      onClick={() => setQuickFilter(chip.id)}
                      className={`h-7 shrink-0 rounded-lg border px-2 text-[11px] font-bold transition-colors sm:h-8 sm:px-2.5 sm:text-xs ${
                        quickFilter === chip.id
                          ? chip.alert
                            ? "border-orange-600 bg-orange-600 text-white"
                            : "border-[#107C41] bg-[#107C41] text-white"
                          : chip.alert
                            ? "border-orange-400 bg-orange-50 text-orange-800 hover:bg-orange-100"
                            : "border-slate-300 bg-white text-slate-700 hover:bg-slate-100"
                      }`}
                    >
                      {chip.label}
                    </button>
                  ))}
                </div>
              )}

              {/* Kanan: Toggle Mode HP / Sheet, Atur Sel (Desktop), Refresh Desktop */}
              <div className="flex shrink-0 items-center gap-1.5">
                <div
                  role="group"
                  aria-label="Pilih mode tampilan AC/AM"
                  className="inline-flex items-center rounded-lg border border-slate-300 bg-slate-100 p-0.5"
                >
                  <button
                    type="button"
                    onClick={() => handleChangeViewLayout("MOBILE_CARDS")}
                    aria-pressed={viewLayout === "MOBILE_CARDS"}
                    title="Tampilan Kartu HP"
                    className={`inline-flex h-6 items-center gap-1 rounded-md px-2 text-[11px] font-bold transition-colors sm:h-7 sm:px-2.5 sm:text-xs ${
                      viewLayout === "MOBILE_CARDS"
                        ? "bg-[#107C41] text-white shadow-2xs"
                        : "text-slate-600 hover:text-slate-900"
                    }`}
                  >
                    <Smartphone className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>HP</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => handleChangeViewLayout("SPREADSHEET")}
                    aria-pressed={viewLayout === "SPREADSHEET"}
                    title="Tampilan Spreadsheet"
                    className={`inline-flex h-6 items-center gap-1 rounded-md px-2 text-[11px] font-bold transition-colors sm:h-7 sm:px-2.5 sm:text-xs ${
                      viewLayout === "SPREADSHEET"
                        ? "bg-[#107C41] text-white shadow-2xs"
                        : "text-slate-600 hover:text-slate-900"
                    }`}
                  >
                    <Table2 className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>Sheet</span>
                  </button>
                </div>

                {activeTab === "SPREADSHEET" && viewLayout === "SPREADSHEET" && (
                  <>
                    <button
                      type="button"
                      onClick={() =>
                        updateLayoutPrefs((prev) => ({
                          ...prev,
                          wrapText: !prev.wrapText,
                        }))
                      }
                      title="Bungkus atau potong teks dalam sel"
                      aria-pressed={layoutPrefs.wrapText}
                      className={`hidden h-8 items-center gap-1 rounded-lg border px-2.5 text-xs font-bold transition-colors sm:inline-flex ${
                        layoutPrefs.wrapText
                          ? "border-[#1A73E8] bg-blue-50 text-[#1A73E8]"
                          : "border-slate-300 bg-white text-slate-700 hover:bg-slate-100"
                      }`}
                    >
                      <WrapText className="h-3.5 w-3.5" aria-hidden="true" />
                      <span className="hidden xl:inline">Wrap</span>
                    </button>

                    <button
                      type="button"
                      onClick={() => setShowLayoutPanel(true)}
                      className="inline-flex h-7 items-center gap-1 rounded-lg border border-[#107C41]/40 bg-emerald-50 px-2 text-[11px] font-bold text-[#107C41] transition hover:bg-emerald-100 sm:h-8 sm:px-2.5 sm:text-xs"
                    >
                      <Columns3 className="h-3.5 w-3.5" aria-hidden="true" />
                      <span className="hidden sm:inline">Atur Sel ({visibleColCount})</span>
                    </button>

                    {filteredTickets.length > 0 && (
                      <button
                        type="button"
                        onClick={handleExportCsv}
                        title="Unduh CSV sesuai urutan kolom saat ini"
                        className="hidden h-8 items-center gap-1 rounded-lg border border-slate-300 bg-white px-2.5 text-xs font-bold text-slate-700 hover:bg-slate-100 sm:inline-flex"
                      >
                        <Download className="h-3.5 w-3.5" aria-hidden="true" />
                        <span className="hidden lg:inline">CSV</span>
                      </button>
                    )}
                  </>
                )}

                <button
                  type="button"
                  onClick={() => loadSummary(tanggal, showSampaiTujuan)}
                  disabled={loading || refreshing}
                  className="hidden h-8 items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-2.5 text-xs font-bold text-slate-800 hover:bg-slate-100 disabled:opacity-60 sm:inline-flex"
                >
                  <RefreshCw
                    className={`h-3.5 w-3.5 text-[#107C41] ${loading || refreshing ? "animate-spin" : ""}`}
                    aria-hidden="true"
                  />
                  <span>Refresh</span>
                </button>
              </div>
            </div>
          </div>
        </div>

        {/* Informasi Kecil [REQ BATAL] untuk AC/AM */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-blue-200/80 bg-blue-50/75 px-3 py-1.5 text-[11px] font-bold text-[#00529B]">
          <div className="flex items-center gap-1.5">
            <Info className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <p className="leading-snug">{REQ_BATAL_INFO_TEXT}</p>
          </div>
          {activeTab === "SPREADSHEET" && !loading && counts.reqToko > 0 && (
            <button
              type="button"
              onClick={() =>
                setQuickFilter(quickFilter === "REQ_TOKO" ? "ALL" : "REQ_TOKO")
              }
              className={`inline-flex items-center gap-1.5 rounded px-2 py-0.5 text-[10.5px] font-black transition ${
                quickFilter === "REQ_TOKO"
                  ? "bg-slate-800 text-white"
                  : "bg-[#E31E24] text-white hover:bg-red-700"
              }`}
            >
              <span>
                {quickFilter === "REQ_TOKO"
                  ? "Tampilkan Semua Baris"
                  : `REQ BATAL TOKO: ${counts.reqToko} menunggu validasi`}
              </span>
            </button>
          )}
        </div>

        {/* Banner Feedback Live dari PIC HO (Butuh Tindakan AC/Toko & Selesai Diproses) */}
        {activeTab === "SPREADSHEET" &&
          !loading &&
          (counts.butuhTindakan > 0 || counts.selesaiPic > 0) && (
            <div
              className={`flex flex-wrap items-center justify-between gap-2 border-b px-3 py-2 text-xs ${
                counts.butuhTindakan > 0
                  ? "border-orange-200 bg-orange-50"
                  : "border-emerald-200 bg-emerald-50/60"
              }`}
            >
              <div className="flex min-w-0 items-start gap-2">
                {counts.butuhTindakan > 0 ? (
                  <AlertCircle
                    className="mt-0.5 h-4 w-4 shrink-0 text-orange-600"
                    aria-hidden="true"
                  />
                ) : (
                  <CheckCircle2
                    className="mt-0.5 h-4 w-4 shrink-0 text-[#107C41]"
                    aria-hidden="true"
                  />
                )}
                <div className="min-w-0">
                  <p className="font-extrabold text-slate-900">
                    {counts.butuhTindakan > 0
                      ? `Feedback PIC HO: ${counts.butuhTindakan} pesanan perlu tindak lanjut AC / Toko`
                      : `Feedback PIC HO: ${counts.selesaiPic} pengajuan sudah selesai diproses`}
                  </p>
                  <p className="text-[11px] font-medium text-slate-600">
                    {counts.butuhTindakan > 0
                      ? "Status terbaru dari PIC HO (misal POD Terkunci / Ditolak) langsung menimpa kolom Status Pesanan. Klik tombol di samping untuk memfilter cepat."
                      : "Semua pengajuan yang diproses PIC HO dapat langsung dilihat pada kolom Status Pesanan."}
                  </p>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                {counts.butuhTindakan > 0 && (
                  <button
                    type="button"
                    onClick={() =>
                      setQuickFilter((prev) =>
                        prev === "BUTUH_TINDAKAN" ? "ALL" : "BUTUH_TINDAKAN"
                      )
                    }
                    className={`inline-flex h-7 items-center gap-1 rounded-lg border px-2.5 text-[11px] font-extrabold transition ${
                      quickFilter === "BUTUH_TINDAKAN"
                        ? "border-orange-700 bg-orange-600 text-white"
                        : "border-orange-400 bg-white text-orange-800 hover:bg-orange-100"
                    }`}
                  >
                    <span>Butuh Tindakan ({counts.butuhTindakan})</span>
                  </button>
                )}
                {counts.selesaiPic > 0 && (
                  <button
                    type="button"
                    onClick={() =>
                      setQuickFilter((prev) =>
                        prev === "SELESAI_PIC" ? "ALL" : "SELESAI_PIC"
                      )
                    }
                    className={`inline-flex h-7 items-center gap-1 rounded-lg border px-2.5 text-[11px] font-extrabold transition ${
                      quickFilter === "SELESAI_PIC"
                        ? "border-[#107C41] bg-[#107C41] text-white"
                        : "border-emerald-300 bg-white text-[#107C41] hover:bg-emerald-50"
                    }`}
                  >
                    <span>Selesai PIC ({counts.selesaiPic})</span>
                  </button>
                )}
                {(quickFilter === "BUTUH_TINDAKAN" ||
                  quickFilter === "SELESAI_PIC") && (
                  <button
                    type="button"
                    onClick={() => setQuickFilter("ALL")}
                    className="inline-flex h-7 items-center rounded-lg border border-slate-300 bg-white px-2 text-[11px] font-bold text-slate-600 hover:bg-slate-100"
                  >
                    Reset
                  </button>
                )}
              </div>
            </div>
          )}

        {errorMsg && (
          <div
            role="alert"
            className="flex flex-wrap items-center justify-between gap-2 border-b border-red-200 bg-red-50 px-4 py-2 text-xs font-bold text-red-700"
          >
            <div className="flex items-center gap-2">
              <AlertCircle className="h-4 w-4 shrink-0" aria-hidden="true" />
              <span>{errorMsg}</span>
            </div>
            <button
              type="button"
              onClick={() => loadSummary(tanggal, showSampaiTujuan, true)}
              className="inline-flex h-7 items-center gap-1 rounded-md border border-red-300 bg-white px-2.5 text-[11px] font-extrabold text-red-700 hover:bg-red-100"
            >
              <RefreshCw className="h-3 w-3" aria-hidden="true" />
              <span>Muat Ulang</span>
            </button>
          </div>
        )}

        {/* Area Sheet Utama */}
        <div className="flex-1">
          {loading ? (
            <div className="flex flex-col items-center justify-center gap-2.5 p-12 text-center text-sm font-semibold text-slate-600">
              <RefreshCw
                className="h-5 w-5 animate-spin text-[#107C41]"
                aria-hidden="true"
              />
              <span>Memuat spreadsheet pendingan {session.supervisor_name}...</span>
            </div>
          ) : tickets.length === 0 ? (
            <div className="p-12 text-center">
              <p className="text-base font-bold text-slate-900">
                Belum ada pendingan untuk tanggal {tanggal}
              </p>
              <p className="mt-1 text-xs text-slate-500">
                Pilih tanggal lain atau buka tanggal data terakhir di bawah.
              </p>
              <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
                <button
                  type="button"
                  onClick={() => setShowAddTicketModal(true)}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-[#107C41] px-4 py-2 text-xs font-bold text-white hover:bg-[#0B5A30]"
                >
                  <Plus className="h-4 w-4" aria-hidden="true" />
                  <span>Tambah Baris Manual</span>
                </button>
                {latestAvailableDate && (
                  <button
                    type="button"
                    onClick={() => handleDateChange(latestAvailableDate)}
                    className="inline-flex items-center gap-2 rounded-lg border border-slate-300 bg-white px-4 py-2 text-xs font-bold text-slate-800 hover:bg-slate-100"
                  >
                    <Calendar className="h-4 w-4 text-[#107C41]" aria-hidden="true" />
                    <span>Lihat Data Terakhir ({latestAvailableDate})</span>
                  </button>
                )}
              </div>
            </div>
          ) : activeTab === "STORES" ? (
            <div>
              {activePendingStores.length > 0 ? (
                <div className={viewLayout === "MOBILE_CARDS" ? "bg-slate-50/70 p-2.5 sm:p-3.5" : ""}>
                  <AcStoreSummaryList
                    stores={activePendingStores}
                    viewMode={viewLayout === "MOBILE_CARDS" ? "CARD" : "TABLE"}
                    onOpenStoreOrders={(kodeToko) => {
                      setSelectedStoreCode(kodeToko);
                      setQuickFilter("ALL");
                      setActiveTab("SPREADSHEET");
                    }}
                  />
                </div>
              ) : (
                <div className="border-b border-slate-200 bg-emerald-50/40 p-8 text-center text-sm font-semibold text-emerald-800">
                  Semua toko pada filter ini sudah selesai ditindaklanjuti.
                </div>
              )}

              {completedPendingStores.length > 0 && (
                <div className="border-t border-slate-200 bg-emerald-50/40">
                  <button
                    type="button"
                    onClick={() => setShowCompletedStores((v) => !v)}
                    className="flex min-h-[44px] w-full items-center justify-between gap-2 px-4 py-2.5 text-left text-xs font-bold text-emerald-900 hover:bg-emerald-50/80"
                  >
                    <span className="inline-flex items-center gap-1.5">
                      {showCompletedStores ? (
                        <ChevronDown className="h-4 w-4" aria-hidden="true" />
                      ) : (
                        <ChevronRight className="h-4 w-4" aria-hidden="true" />
                      )}
                      Toko Sudah Selesai Semua ({completedPendingStores.length}{" "}
                      toko)
                    </span>
                    <span className="text-[11px] font-semibold text-emerald-700">
                      {showCompletedStores ? "Sembunyikan" : "Lihat"}
                    </span>
                  </button>
                  {showCompletedStores && (
                    <div className={viewLayout === "MOBILE_CARDS" ? "p-2.5 sm:p-3.5" : ""}>
                      <AcStoreSummaryList
                        stores={completedPendingStores}
                        viewMode={viewLayout === "MOBILE_CARDS" ? "CARD" : "TABLE"}
                        onOpenStoreOrders={(kodeToko) => {
                          setSelectedStoreCode(kodeToko);
                          setQuickFilter("ALL");
                          setActiveTab("SPREADSHEET");
                        }}
                      />
                    </div>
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
                viewLayout === "MOBILE_CARDS" ? (
                  <AcAmMobileCards
                    tickets={activeFilteredTickets}
                    groupingOptions={options.grouping}
                    reqBatalOptions={options.alasan_req_batal}
                    workflowNodes={options.workflowNodes}
                    onAddReqBatalOption={handleAddReqBatalOption}
                    onSaveRow={handleSaveRow}
                    proofsByKey={proofsByKey}
                    googleDriveReady={googleDriveReady}
                    onSaveProof={handleSaveProof}
                    referenceDate={tanggal}
                    supervisorName={session.supervisor_name}
                    pendingAutoProofDraft={pendingAutoProofDraft}
                    onConsumedAutoProofDraft={() => setPendingAutoProofDraft(null)}
                  />
                ) : (
                  <AcAmSpreadsheet
                    tickets={activeFilteredTickets}
                    groupingOptions={options.grouping}
                    reqBatalOptions={options.alasan_req_batal}
                    workflowNodes={options.workflowNodes}
                    layoutPrefs={layoutPrefs}
                    onChangeLayoutPrefs={updateLayoutPrefs}
                    onAddReqBatalOption={handleAddReqBatalOption}
                    onSaveRow={handleSaveRow}
                    proofsByKey={proofsByKey}
                    googleDriveReady={googleDriveReady}
                    onSaveProof={handleSaveProof}
                    referenceDate={tanggal}
                    supervisorName={session.supervisor_name}
                    pendingAutoProofDraft={pendingAutoProofDraft}
                    onConsumedAutoProofDraft={() => setPendingAutoProofDraft(null)}
                  />
                )
              ) : (
                <div className="border-b border-slate-200 bg-emerald-50/40 p-8 text-center text-sm font-semibold text-emerald-800">
                  Semua pesanan pada filter ini sudah diselesaikan.
                </div>
              )}

              {completedFilteredTickets.length > 0 && (
                <div className="border-t border-emerald-200 bg-emerald-50/50">
                  <button
                    type="button"
                    onClick={() => setShowCompletedOrders((v) => !v)}
                    className="flex min-h-[44px] w-full items-center justify-between gap-2 px-4 py-2.5 text-left text-xs font-bold text-emerald-900 hover:bg-emerald-50/80"
                  >
                    <span className="inline-flex items-center gap-1.5">
                      {showCompletedOrders ? (
                        <ChevronDown className="h-4 w-4" aria-hidden="true" />
                      ) : (
                        <ChevronRight className="h-4 w-4" aria-hidden="true" />
                      )}
                      Sudah Dikonfirmasi AC / Toko (
                      {completedFilteredTickets.length} Order — SLA dinonaktifkan)
                    </span>
                    <span className="rounded-md border border-emerald-300 bg-white px-2 py-0.5 text-[11px] font-extrabold text-emerald-800">
                      {showCompletedOrders ? "Sembunyikan" : "Tampilkan"}
                    </span>
                  </button>
                  {showCompletedOrders &&
                    (viewLayout === "MOBILE_CARDS" ? (
                      <AcAmMobileCards
                        tickets={completedFilteredTickets}
                        groupingOptions={options.grouping}
                        reqBatalOptions={options.alasan_req_batal}
                        workflowNodes={options.workflowNodes}
                        onAddReqBatalOption={handleAddReqBatalOption}
                        onSaveRow={handleSaveRow}
                        proofsByKey={proofsByKey}
                        googleDriveReady={googleDriveReady}
                        onSaveProof={handleSaveProof}
                        referenceDate={tanggal}
                        supervisorName={session.supervisor_name}
                        isCompletedSection
                      />
                    ) : (
                      <AcAmSpreadsheet
                        tickets={completedFilteredTickets}
                        groupingOptions={options.grouping}
                        reqBatalOptions={options.alasan_req_batal}
                        workflowNodes={options.workflowNodes}
                        layoutPrefs={layoutPrefs}
                        onChangeLayoutPrefs={updateLayoutPrefs}
                        onAddReqBatalOption={handleAddReqBatalOption}
                        onSaveRow={handleSaveRow}
                        proofsByKey={proofsByKey}
                        googleDriveReady={googleDriveReady}
                        onSaveProof={handleSaveProof}
                        caption="Pesanan Sudah Dikonfirmasi AC / Toko"
                        showFormulaBar={false}
                        referenceDate={tanggal}
                        supervisorName={session.supervisor_name}
                        isCompletedSection
                      />
                    ))}
                </div>
              )}
            </div>
          )}
        </div>

        {/* Bottom Excel Sheet Tabs + Status Strip */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-300 bg-[#F1F5F9] px-3 py-1.5">
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => setActiveTab("SPREADSHEET")}
              className={`inline-flex items-center gap-1.5 rounded-md border px-3 py-1 text-xs font-bold transition-colors ${
                activeTab === "SPREADSHEET"
                  ? "border-slate-300 border-b-2 border-b-[#107C41] bg-white text-[#107C41] shadow-2xs"
                  : "border-transparent text-slate-600 hover:bg-slate-200/70"
              }`}
            >
              <Table2 className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Sheet1: Pendingan ({tickets.length})</span>
            </button>

            <button
              type="button"
              onClick={() => setActiveTab("STORES")}
              className={`inline-flex items-center gap-1.5 rounded-md border px-3 py-1 text-xs font-bold transition-colors ${
                activeTab === "STORES"
                  ? "border-slate-300 border-b-2 border-b-[#107C41] bg-white text-[#107C41] shadow-2xs"
                  : "border-transparent text-slate-600 hover:bg-slate-200/70"
              }`}
            >
              <Store className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Sheet2: Rekap Toko ({pendingStoreCount})</span>
            </button>
          </div>

          <p className="text-[11px] font-medium text-slate-500">
            Cabang <strong>{resolvedCabang}</strong> • {totalSupervisedStores}{" "}
            toko binaan
            {lastLoadedLabel ? ` • Sync ${lastLoadedLabel}` : ""}
          </p>
        </div>
      </div>

      <PicContactDirectory
        selectedCabang={resolvedCabang}
        fixedIdentity={{
          role: session.role,
          supervisorName: session.supervisor_name,
          cabang: resolvedCabang,
          region: tickets.find((t) => t.region?.trim())?.region?.trim() ?? "",
        }}
      />

      {/* Modal Tambah Baris Pesanan Manual AC/AM */}
      {showAddTicketModal && (
        <AddAcTicketModal
          open={showAddTicketModal}
          tanggal={tanggal}
          stores={stores}
          defaultStoreCode={selectedStoreCode}
          groupingOptions={options.grouping}
          reqBatalOptions={options.alasan_req_batal}
          onClose={() => setShowAddTicketModal(false)}
          onCreated={handleManualTicketCreated}
        />
      )}

      {/* Drawer "Atur Kolom & Sel" — Tersimpan Otomatis di Perangkat */}
      {showLayoutPanel && (
        <div
          className="fixed inset-0 z-50 flex justify-end bg-slate-950/35 backdrop-blur-[1px]"
          onClick={() => setShowLayoutPanel(false)}
          role="dialog"
          aria-modal="true"
          aria-label="Atur Tata Letak Kolom dan Sel"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="flex h-full w-full max-w-md flex-col bg-white shadow-2xl"
          >
            {/* Header Drawer */}
            <div className="flex items-center justify-between border-b border-slate-200 px-4 py-3">
              <div>
                <h2 className="text-sm font-extrabold text-slate-900">
                  Atur Tata Letak Sel &amp; Kolom
                </h2>
                <p className="text-[11px] text-slate-500">
                  Pengaturan tersimpan otomatis di browser Anda.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setShowLayoutPanel(false)}
                aria-label="Tutup pengaturan sel"
                className="flex h-8 w-8 items-center justify-center rounded-lg bg-slate-100 text-slate-600 hover:bg-slate-200"
              >
                <X className="h-4 w-4" aria-hidden="true" />
              </button>
            </div>

            {/* Isi Pengaturan */}
            <div className="flex-1 space-y-5 overflow-y-auto p-4">
              {/* 1. Tinggi Baris / Kepadatan */}
              <div>
                <p className="text-xs font-bold uppercase tracking-wide text-slate-500">
                  Kepadatan Baris Sel
                </p>
                <div className="mt-2 grid grid-cols-3 gap-1.5">
                  {(
                    [
                      { id: "compact", label: "Rapat" },
                      { id: "normal", label: "Normal" },
                      { id: "comfortable", label: "Lega" },
                    ] as Array<{ id: SheetDensity; label: string }>
                  ).map((opt) => (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() =>
                        updateLayoutPrefs((prev) => ({
                          ...prev,
                          density: opt.id,
                        }))
                      }
                      className={`h-9 rounded-lg border text-xs font-bold transition ${
                        layoutPrefs.density === opt.id
                          ? "border-[#107C41] bg-[#107C41] text-white"
                          : "border-slate-200 bg-slate-50 text-slate-700 hover:bg-slate-100"
                      }`}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              </div>

              {/* 2. Freeze Kolom Kiri */}
              <div>
                <p className="flex items-center gap-1.5 text-xs font-bold uppercase tracking-wide text-slate-500">
                  <Lock className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>Bekukan Kolom Kiri (Freeze)</span>
                </p>
                <div className="mt-2 grid grid-cols-4 gap-1.5">
                  {([0, 1, 2, 3] as const).map((cnt) => (
                    <button
                      key={cnt}
                      type="button"
                      onClick={() =>
                        updateLayoutPrefs((prev) => ({
                          ...prev,
                          freezeCount: cnt,
                        }))
                      }
                      className={`h-9 rounded-lg border text-xs font-bold transition ${
                        layoutPrefs.freezeCount === cnt
                          ? "border-[#107C41] bg-[#107C41] text-white"
                          : "border-slate-200 bg-slate-50 text-slate-700 hover:bg-slate-100"
                      }`}
                    >
                      {cnt === 0 ? "Off" : `${cnt} Kolom`}
                    </button>
                  ))}
                </div>
              </div>

              {/* 3. Wrap Text */}
              <div className="flex items-center justify-between rounded-xl border border-slate-200 bg-slate-50 px-3.5 py-2.5">
                <div>
                  <p className="text-xs font-bold text-slate-800">
                    Bungkus Teks (Wrap Text)
                  </p>
                  <p className="text-[11px] text-slate-500">
                    Tampilkan teks panjang ke baris baru di dalam sel.
                  </p>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={layoutPrefs.wrapText}
                  onClick={() =>
                    updateLayoutPrefs((prev) => ({
                      ...prev,
                      wrapText: !prev.wrapText,
                    }))
                  }
                  className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors ${
                    layoutPrefs.wrapText ? "bg-[#107C41]" : "bg-slate-300"
                  }`}
                >
                  <span
                    className={`inline-block h-4 w-4 rounded-full bg-white shadow transition-transform ${
                      layoutPrefs.wrapText ? "translate-x-6" : "translate-x-1"
                    }`}
                  />
                </button>
              </div>

              {/* 4. Urutan & Tampilkan/Sembunyikan Kolom */}
              <div>
                <div className="flex items-center justify-between">
                  <p className="text-xs font-bold uppercase tracking-wide text-slate-500">
                    Urutan &amp; Pilihan Kolom
                  </p>
                  <span className="text-[11px] text-slate-400">
                    Atau seret huruf A, B, C di tabel
                  </span>
                </div>

                <div className="mt-2 space-y-1.5">
                  {layoutPrefs.order.map((colId, idx) => {
                    const colDef = SHEET_COLUMN_MAP[colId];
                    const isVisible = !layoutPrefs.hidden.includes(colId);
                    const customWidth = layoutPrefs.widths[colId];
                    return (
                      <div
                        key={colId}
                        className={`flex items-center justify-between gap-2 rounded-xl border px-3 py-2 ${
                          isVisible
                            ? "border-slate-200 bg-white"
                            : "border-dashed border-slate-200 bg-slate-50/70 opacity-75"
                        }`}
                      >
                        <button
                          type="button"
                          onClick={() => toggleColumnVisible(colId)}
                          className="flex min-w-0 flex-1 items-center gap-2 text-left"
                        >
                          {isVisible ? (
                            <Eye
                              className="h-4 w-4 shrink-0 text-[#107C41]"
                              aria-hidden="true"
                            />
                          ) : (
                            <EyeOff
                              className="h-4 w-4 shrink-0 text-slate-400"
                              aria-hidden="true"
                            />
                          )}
                          <div className="min-w-0">
                            <p className="truncate text-xs font-bold text-slate-800">
                              {colDef.label}
                            </p>
                            <p className="text-[10px] text-slate-400">
                              Lebar: {customWidth ?? colDef.defaultWidth}px
                              {colDef.editable ? " • Input" : ""}
                            </p>
                          </div>
                        </button>

                        <div className="flex shrink-0 items-center gap-1">
                          <button
                            type="button"
                            onClick={() => moveColumn(colId, -1)}
                            disabled={idx === 0}
                            aria-label={`Geser ${colDef.label} ke kiri`}
                            className="flex h-7 w-7 items-center justify-center rounded-md border border-slate-200 bg-slate-50 text-slate-600 hover:bg-slate-100 disabled:opacity-30"
                          >
                            <ArrowUp className="h-3.5 w-3.5" aria-hidden="true" />
                          </button>
                          <button
                            type="button"
                            onClick={() => moveColumn(colId, 1)}
                            disabled={idx === layoutPrefs.order.length - 1}
                            aria-label={`Geser ${colDef.label} ke kanan`}
                            className="flex h-7 w-7 items-center justify-center rounded-md border border-slate-200 bg-slate-50 text-slate-600 hover:bg-slate-100 disabled:opacity-30"
                          >
                            <ArrowDown className="h-3.5 w-3.5" aria-hidden="true" />
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            </div>

            {/* Footer Drawer */}
            <div className="flex items-center justify-between gap-2 border-t border-slate-200 bg-slate-50 px-4 py-3">
              <button
                type="button"
                onClick={() => {
                  updateLayoutPrefs(() => DEFAULT_SHEET_LAYOUT);
                  showToast("Tata letak sel dikembalikan ke default.");
                }}
                className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 text-xs font-bold text-slate-700 hover:bg-slate-100"
              >
                <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Reset Default</span>
              </button>

              <button
                type="button"
                onClick={() => setShowLayoutPanel(false)}
                className="inline-flex h-9 items-center rounded-lg bg-[#107C41] px-4 text-xs font-bold text-white hover:bg-[#0B5A30]"
              >
                Selesai
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
