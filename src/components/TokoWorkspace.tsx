"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import {
  AlertCircle,
  Calendar,
  Check,
  CheckCircle2,
  Copy,
  CopyCheck,
  Loader2,
  RefreshCw,
  Search,
  Send,
  X,
} from "lucide-react";
import type { DropdownOptionsMap } from "@/components/ReportDrawer";
import { SyncSourceBadge } from "@/components/SyncSourceBadge";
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

interface StoreSuggestion {
  kode_toko: string;
  nama_toko: string;
  cabang: string | null;
  tipe_toko: "DS" | "REG" | null;
  nama_ac: string | null;
  nama_am: string | null;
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

function isUrgentSla(sla: string | null | undefined): boolean {
  const s = (sla ?? "").trim();
  return s.startsWith("7.") || s.startsWith("6.") || s.startsWith("5.");
}

function deriveInitialDraft(ticket: MonitoringTicket): TicketDraft {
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

interface TokoWorkspaceProps {
  session: TokoSession;
  initialDate: string;
}

export function TokoWorkspace({ session, initialDate }: TokoWorkspaceProps) {
  const router = useRouter();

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

  // Identitas toko
  const currentStoreLabel = `${session.kode_toko} - ${session.nama_toko}`;
  const [isEditingStore, setIsEditingStore] = useState(false);
  const [storeSearchText, setStoreSearchText] = useState(currentStoreLabel);
  const [storeSuggestions, setStoreSuggestions] = useState<StoreSuggestion[]>(
    []
  );
  const [loadingStores, setLoadingStores] = useState(false);
  const [switchingStore, setSwitchingStore] = useState(false);

  const [namaPejabat, setNamaPejabat] = useState("");
  const [jumlahPersonil, setJumlahPersonil] = useState("");

  // Kondisi motor *
  const [motorMode, setMotorMode] = useState<"BAIK" | "RUSAK">("BAIK");
  const [kondisiMotorDetail, setKondisiMotorDetail] = useState(
    "Motor Rusak / Bengkel"
  );

  // Pilihan Alasan SLA >1Jam & dropdown per No. Shipment
  const [ticketDrafts, setTicketDrafts] = useState<Record<number, TicketDraft>>(
    {}
  );
  const [selectedIds, setSelectedIds] = useState<number[]>([]);
  const [copiedId, setCopiedId] = useState<number | null>(null);

  const lastFocusRefreshRef = useRef<number>(0);
  const motorTouchedRef = useRef<boolean>(false);

  // Sinkron status online browser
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

  // Restore nama COS & jumlah personil dari localStorage
  useEffect(() => {
    const id = setTimeout(() => {
      try {
        const savedName = window.localStorage.getItem(REPORTER_STORAGE_KEY);
        if (savedName) setNamaPejabat(savedName);
        const savedPersonil = window.localStorage.getItem(PERSONIL_STORAGE_KEY);
        if (savedPersonil) setJumlahPersonil(savedPersonil);
      } catch {
        // Abaikan jika localStorage tidak tersedia
      }
    }, 0);
    return () => clearTimeout(id);
  }, []);

  // Muat opsi dropdown dari SistemSAPA (Grouping Kendala + Pembatalan)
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

  // Autocomplete ganti toko inline pada field "Kode atau nama toko *"
  useEffect(() => {
    if (!isEditingStore) return;
    const trimmed = storeSearchText.trim();
    if (trimmed.length < 2) return;

    const controller = new AbortController();
    const timer = setTimeout(async () => {
      setLoadingStores(true);
      try {
        const res = await fetch(
          `/api/lookup/stores?q=${encodeURIComponent(trimmed)}`,
          { signal: controller.signal }
        );
        const data = await res.json();
        if (data.ok) {
          setStoreSuggestions(data.stores ?? []);
        }
      } catch {
        // Abaikan abort
      } finally {
        setLoadingStores(false);
      }
    }, 220);

    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [isEditingStore, storeSearchText]);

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
      setTicketDrafts({});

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
        setJumlahPersonil((prev) =>
          prev || String(firstWithPersonil.jumlah_personil)
        );
      }

      // Otomatis centang shipment yang belum diisi (atau semua jika hanya 1 order)
      const unreportedIds = list
        .filter((t) => isTicketUnreported(t))
        .map((t) => t.id);
      if (unreportedIds.length > 0) {
        setSelectedIds(unreportedIds);
      } else if (list.length === 1) {
        setSelectedIds([list[0].id]);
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

  function handleStoreInputChange(value: string) {
    setIsEditingStore(true);
    setStoreSearchText(value);
    if (value.trim().length < 2) {
      setStoreSuggestions([]);
      setLoadingStores(false);
    }
  }

  async function handleSwitchStore(store: StoreSuggestion) {
    setSwitchingStore(true);
    setErrorMsg(null);
    try {
      const res = await fetch("/api/auth/select", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          role: "TOKO",
          kode_toko: store.kode_toko,
          actor_name: namaPejabat.trim(),
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) {
        throw new Error(data.error || "Gagal mengganti toko.");
      }
      setIsEditingStore(false);
      setStoreSuggestions([]);
      setStoreSearchText(`${store.kode_toko} - ${store.nama_toko}`);
      router.refresh();
      await loadTickets(tanggal, showSampaiTujuan);
      showToast(`Berpindah ke toko [${store.kode_toko}] ${store.nama_toko}`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Gagal mengganti toko.");
    } finally {
      setSwitchingStore(false);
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

  const groupingOptions = useMemo(
    () => options.grouping.map((o) => o.label),
    [options.grouping]
  );

  const pembatalanOptions = useMemo(() => {
    const list = options.alasan_pembatalan ?? [];
    if (list.length > 0) return list.map((o) => o.label);
    return DEFAULT_PEMBATALAN_CATEGORIES;
  }, [options.alasan_pembatalan]);

  function getDraft(ticket: MonitoringTicket): TicketDraft {
    return ticketDrafts[ticket.id] ?? deriveInitialDraft(ticket);
  }

  function updateTicketDraft(
    ticket: MonitoringTicket,
    patch: Partial<TicketDraft>
  ) {
    setTicketDrafts((prev) => {
      const current = prev[ticket.id] ?? deriveInitialDraft(ticket);
      const next: TicketDraft = { ...current, ...patch };

      // Saat berpindah Keterlambatan <-> Pembatalan, reset kategori jika tidak ada di dropdown baru
      if (patch.reasonType && patch.reasonType !== current.reasonType) {
        const validPool =
          patch.reasonType === "KETERLAMBATAN"
            ? groupingOptions
            : pembatalanOptions;
        if (!validPool.includes(next.category)) {
          next.category = "";
        }
      }

      return { ...prev, [ticket.id]: next };
    });

    // Otomatis centang No. Shipment saat user memilih alasan/dropdown
    setSelectedIds((prev) =>
      prev.includes(ticket.id) ? prev : [...prev, ticket.id]
    );
  }

  const firstFilledDraft = useMemo(() => {
    for (const t of tickets) {
      const d = ticketDrafts[t.id] ?? deriveInitialDraft(t);
      if (d.category.trim()) return d;
    }
    return null;
  }, [tickets, ticketDrafts]);

  function applyFirstDraftToAll() {
    if (!firstFilledDraft) return;
    setTicketDrafts((prev) => {
      const next = { ...prev };
      for (const t of tickets) {
        next[t.id] = { ...firstFilledDraft };
      }
      return next;
    });
    setSelectedIds(tickets.map((t) => t.id));
    showToast(
      `Alasan "${firstFilledDraft.category}" diterapkan ke ${tickets.length} shipment.`
    );
  }

  const unreportedIds = useMemo(
    () => tickets.filter((t) => isTicketUnreported(t)).map((t) => t.id),
    [tickets]
  );

  async function handleSubmitReport(e: React.FormEvent) {
    e.preventDefault();
    setErrorMsg(null);

    const cleanNama = namaPejabat.trim();
    if (!cleanNama) {
      setErrorMsg("Isi Nama Kepala Toko (COS) terlebih dahulu.");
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
      setErrorMsg("Centang minimal 1 No. Shipment sebelum mengirim laporan.");
      return;
    }

    const targetTickets = tickets.filter((t) => selectedIds.includes(t.id));
    for (const ticket of targetTickets) {
      const draft = getDraft(ticket);
      if (!draft.category.trim()) {
        setErrorMsg(
          `Pilih alasan ${
            draft.reasonType === "PEMBATALAN" ? "Pembatalan" : "Keterlambatan"
          } pada No. Shipment ${ticket.shipment}.`
        );
        return;
      }
    }

    const kondisiMotorValue =
      motorMode === "BAIK"
        ? "Motor Ready"
        : kondisiMotorDetail || "Motor Rusak / Bengkel";

    // Kelompokkan payload identik agar hemat request bila beberapa shipment punya alasan sama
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
      const draft = getDraft(ticket);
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
      setTicketDrafts((prev) => {
        const next = { ...prev };
        for (const id of submittedSet) {
          delete next[id];
        }
        return next;
      });

      showToast(
        `Laporan ${updatedRows.length} shipment berhasil dikirim ke SistemSAPA!`
      );
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : "Gagal mengirim laporan."
      );
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="space-y-4 pb-8">
      {toastMsg && (
        <div className="fixed bottom-4 left-4 right-4 z-50 flex items-center justify-center gap-2 rounded-xl bg-[#107C41] px-4 py-3 text-sm font-bold text-white shadow-lg sm:left-auto sm:right-5">
          <CheckCircle2 className="h-4 w-4 shrink-0" />
          <span>{toastMsg}</span>
        </div>
      )}

      {/* Header Kondisi Toko */}
      <header className="pt-1">
        <h1 className="text-[26px] font-bold tracking-tight text-slate-900">
          Kondisi toko
        </h1>
        <p className="mt-0.5 text-xs text-slate-500">
          Isi kondisi aktual, lalu kirim laporan.
        </p>

        <div className="mt-3 flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => setShowDatePicker((v) => !v)}
            className="inline-flex items-center gap-1.5 rounded-full border border-slate-300 bg-white px-3 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50"
          >
            <span>{formatWibLongDate(tanggal)}</span>
          </button>

          <button
            type="button"
            onClick={() => loadTickets(tanggal, showSampaiTujuan)}
            disabled={loading}
            className="inline-flex items-center gap-1.5 rounded-full border border-slate-300 bg-white px-3 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-60"
          >
            <RefreshCw
              className={`h-3 w-3 text-slate-600 ${loading ? "animate-spin" : ""}`}
            />
            <span>Muat ulang</span>
          </button>

          <span
            className={`inline-flex items-center rounded-full border px-3 py-1 text-xs font-semibold ${
              isOnline
                ? "border-emerald-200 bg-emerald-50 text-emerald-700"
                : "border-red-200 bg-red-50 text-red-700"
            }`}
          >
            {isOnline ? "Online" : "Offline"}
          </span>
        </div>

        {showDatePicker && (
          <div className="mt-2.5 flex items-center gap-2 rounded-xl border border-slate-200 bg-white p-2.5 shadow-xs">
            <Calendar className="h-4 w-4 text-slate-500" />
            <input
              type="date"
              value={tanggal}
              onChange={(e) => {
                setLoading(true);
                setErrorMsg(null);
                setTanggal(e.target.value);
                setShowDatePicker(false);
              }}
              className="flex-1 bg-transparent text-xs font-semibold text-slate-900 focus:outline-none"
            />
            <button
              type="button"
              onClick={() => setShowDatePicker(false)}
              className="text-xs font-medium text-slate-500 hover:text-slate-700"
            >
              Tutup
            </button>
          </div>
        )}
      </header>

      <form onSubmit={handleSubmitReport} className="space-y-4">
        {/* Kartu 1: Identitas toko */}
        <section className="space-y-3.5 rounded-2xl border border-slate-200 bg-white p-4 shadow-xs">
          <h2 className="text-sm font-bold text-slate-900">Identitas toko</h2>

          <div className="relative">
            <label
              htmlFor="toko-identitas-kode"
              className="block text-xs font-semibold text-slate-700"
            >
              Kode atau nama toko <span className="text-slate-700">*</span>
            </label>
            <div className="relative mt-1.5">
              <input
                id="toko-identitas-kode"
                type="text"
                value={isEditingStore ? storeSearchText : currentStoreLabel}
                onFocus={() => {
                  if (!isEditingStore) {
                    setIsEditingStore(true);
                    setStoreSearchText("");
                    setStoreSuggestions([]);
                  }
                }}
                onChange={(e) => handleStoreInputChange(e.target.value)}
                placeholder="Ketik kode atau nama toko"
                disabled={switchingStore}
                className="w-full rounded-xl border border-slate-300 bg-white px-3.5 py-2.5 pr-9 text-sm text-slate-900 placeholder:text-slate-400 focus:border-[#1E40AF] focus:outline-none focus:ring-2 focus:ring-[#1E40AF]/15"
              />
              {isEditingStore ? (
                <button
                  type="button"
                  onClick={() => {
                    setIsEditingStore(false);
                    setStoreSearchText(currentStoreLabel);
                    setStoreSuggestions([]);
                  }}
                  aria-label="Batal ganti toko"
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 rounded p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-600"
                >
                  <X className="h-4 w-4" />
                </button>
              ) : (
                <Search className="pointer-events-none absolute right-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
              )}
            </div>

            {isEditingStore && (
              <div className="mt-1.5 overflow-hidden rounded-xl border border-slate-200 bg-white shadow-sm">
                {loadingStores ? (
                  <p className="px-3 py-2 text-xs text-slate-500">
                    Mencari toko...
                  </p>
                ) : storeSearchText.trim().length < 2 ? (
                  <p className="px-3 py-2 text-xs text-slate-500">
                    Ketik minimal 2 huruf/angka untuk ganti toko.
                  </p>
                ) : storeSuggestions.length === 0 ? (
                  <p className="px-3 py-2 text-xs text-slate-500">
                    Toko tidak ditemukan.
                  </p>
                ) : (
                  <ul className="max-h-48 divide-y divide-slate-100 overflow-y-auto">
                    {storeSuggestions.map((s) => (
                      <li key={s.kode_toko}>
                        <button
                          type="button"
                          onClick={() => handleSwitchStore(s)}
                          className="flex w-full items-center justify-between px-3 py-2 text-left text-xs hover:bg-slate-50"
                        >
                          <span className="font-semibold text-slate-900">
                            {s.kode_toko} - {s.nama_toko}
                          </span>
                          <span className="text-[11px] text-slate-500">
                            {s.cabang || "-"}
                          </span>
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}
          </div>

          <div>
            <label
              htmlFor="toko-cos-name"
              className="block text-xs font-semibold text-slate-700"
            >
              Nama Kepala Toko (COS) <span className="text-slate-700">*</span>
            </label>
            <input
              id="toko-cos-name"
              type="text"
              value={namaPejabat}
              onChange={(e) => handleNamaPejabatChange(e.target.value)}
              placeholder="Ketik nama Kepala Toko / COS"
              maxLength={80}
              className="mt-1.5 w-full rounded-xl border border-slate-300 bg-white px-3.5 py-2.5 text-sm text-slate-900 placeholder:text-slate-400 focus:border-[#1E40AF] focus:outline-none focus:ring-2 focus:ring-[#1E40AF]/15"
            />
          </div>

          <div>
            <label
              htmlFor="toko-personil-count"
              className="block text-xs font-semibold text-slate-700"
            >
              Jumlah Personil Bertugas{" "}
              <span className="text-slate-700">*</span>
            </label>
            <input
              id="toko-personil-count"
              type="number"
              inputMode="numeric"
              min={0}
              max={99}
              value={jumlahPersonil}
              onChange={(e) => handlePersonilChange(e.target.value)}
              placeholder="Contoh: 3"
              className="mt-1.5 w-full rounded-xl border border-slate-300 bg-white px-3.5 py-2.5 text-sm text-slate-900 placeholder:text-slate-400 focus:border-[#1E40AF] focus:outline-none focus:ring-2 focus:ring-[#1E40AF]/15"
            />
          </div>
        </section>

        {/* Kartu 2: Kondisi motor * */}
        <section className="rounded-2xl border border-slate-200 bg-white p-4 shadow-xs">
          <h2 className="text-sm font-bold text-slate-900">
            Kondisi motor <span className="text-slate-700">*</span>
          </h2>

          <div className="mt-3 grid grid-cols-2 gap-2.5">
            {(
              [
                { id: "BAIK", label: "Baik" },
                { id: "RUSAK", label: "Rusak" },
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
                  className={`flex items-center gap-2.5 rounded-xl border px-3.5 py-3 text-left text-sm font-semibold transition-colors ${
                    checked
                      ? "border-[#1E40AF] bg-blue-50/30 text-slate-900 ring-1 ring-[#1E40AF]/20"
                      : "border-slate-300 bg-white text-slate-700 hover:bg-slate-50"
                  }`}
                >
                  <span
                    className={`flex h-4 w-4 shrink-0 items-center justify-center rounded-full border ${
                      checked ? "border-[#1E3A8A]" : "border-slate-400"
                    }`}
                  >
                    {checked && (
                      <span className="h-2 w-2 rounded-full bg-[#1E3A8A]" />
                    )}
                  </span>
                  <span>{opt.label}</span>
                </button>
              );
            })}
          </div>

          {motorMode === "RUSAK" && (
            <div className="mt-2.5 flex flex-wrap gap-1.5">
              {RUSAK_MOTOR_SUBOPTIONS.map((sub) => (
                <button
                  key={sub}
                  type="button"
                  onClick={() => {
                    motorTouchedRef.current = true;
                    setKondisiMotorDetail(sub);
                  }}
                  className={`rounded-full border px-3 py-1 text-xs font-medium transition-colors ${
                    kondisiMotorDetail === sub
                      ? "border-[#1E40AF] bg-blue-50 text-[#1E40AF]"
                      : "border-slate-300 bg-slate-50 text-slate-600 hover:bg-slate-100"
                  }`}
                >
                  {sub}
                </button>
              ))}
            </div>
          )}
        </section>

        {/* Kartu 3: Data No. Shipment -> Alasan SLA >1Jam (Keterlambatan / Pembatalan + Dropdown) */}
        <section className="rounded-2xl border border-slate-200 bg-white p-4 shadow-xs">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div>
              <h2 className="text-sm font-bold text-slate-900">
                Data No. Shipment ({tickets.length}){" "}
                <span className="text-slate-700">*</span>
              </h2>
              <p className="mt-0.5 text-[11px] text-slate-500">
                Pilih <strong>Alasan SLA &gt;1Jam</strong> (Keterlambatan atau
                Pembatalan) pada tiap No. Shipment.
              </p>
            </div>

            {tickets.length > 0 && (
              <div className="flex flex-wrap items-center gap-1.5">
                {tickets.length > 1 && firstFilledDraft && (
                  <button
                    type="button"
                    onClick={applyFirstDraftToAll}
                    className="inline-flex items-center gap-1 rounded-lg border border-blue-200 bg-blue-50 px-2 py-1 text-[11px] font-semibold text-[#1E40AF] hover:bg-blue-100"
                  >
                    <CopyCheck className="h-3 w-3" />
                    <span>Samakan Semua</span>
                  </button>
                )}
                {unreportedIds.length > 0 && (
                  <button
                    type="button"
                    onClick={() => setSelectedIds(unreportedIds)}
                    className="rounded-lg border border-slate-200 bg-slate-50 px-2 py-1 text-[11px] font-semibold text-slate-700 hover:bg-slate-100"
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
                  className="rounded-lg border border-slate-200 bg-slate-50 px-2 py-1 text-[11px] font-semibold text-slate-700 hover:bg-slate-100"
                >
                  {selectedIds.length === tickets.length
                    ? "Lepas Semua"
                    : "Pilih Semua"}
                </button>
              </div>
            )}
          </div>

          {hiddenSampaiTujuanCount > 0 && (
            <label className="mt-2 inline-flex cursor-pointer items-center gap-1.5 text-[11px] text-slate-500">
              <input
                type="checkbox"
                checked={showSampaiTujuan}
                onChange={(e) => {
                  setLoading(true);
                  setErrorMsg(null);
                  setShowSampaiTujuan(e.target.checked);
                }}
                className="h-3.5 w-3.5 accent-[#1E40AF]"
              />
              <span>
                Tampilkan &ldquo;Sampai Tujuan&rdquo; ({hiddenSampaiTujuanCount}
                )
              </span>
            </label>
          )}

          {loading ? (
            <div className="mt-3 rounded-xl border border-slate-200 bg-slate-50 px-3 py-5 text-center text-xs text-slate-500">
              Memuat data No. Shipment...
            </div>
          ) : tickets.length === 0 ? (
            <div className="mt-3 rounded-xl border border-dashed border-slate-300 bg-slate-50 px-3 py-5 text-center">
              <p className="text-xs font-medium text-slate-600">
                Tidak ada pesanan tertunda untuk tanggal {tanggal}.
              </p>
              {latestAvailableDate && (
                <button
                  type="button"
                  onClick={() => {
                    setLoading(true);
                    setErrorMsg(null);
                    setTanggal(latestAvailableDate);
                  }}
                  className="mt-2 inline-flex items-center gap-1 rounded-lg bg-white px-3 py-1.5 text-xs font-semibold text-[#1E40AF] ring-1 ring-slate-300 hover:bg-slate-50"
                >
                  <Calendar className="h-3.5 w-3.5" />
                  <span>Lihat Data Terakhir ({latestAvailableDate})</span>
                </button>
              )}
            </div>
          ) : (
            <div className="mt-3 space-y-2.5">
              {tickets.map((ticket) => {
                const checked = selectedIds.includes(ticket.id);
                const unreported = isTicketUnreported(ticket);
                const draft = getDraft(ticket);
                const urgent = isUrgentSla(ticket.sla);
                const dropdownItems =
                  draft.reasonType === "PEMBATALAN"
                    ? pembatalanOptions
                    : groupingOptions;

                // Pastikan nilai lama tetap tampil di dropdown jika belum masuk opsi aktif
                const hasCustomExisting =
                  Boolean(draft.category) &&
                  !dropdownItems.includes(draft.category);

                return (
                  <div
                    key={ticket.id}
                    className={`rounded-xl border p-3 transition-colors ${
                      checked
                        ? "border-[#1E40AF] bg-blue-50/20"
                        : "border-slate-200 bg-slate-50/50"
                    }`}
                  >
                    {/* Header Kecil: Checkbox + No. Shipment + Nama Konsumen */}
                    <div className="flex items-start gap-2.5">
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => toggleSelect(ticket.id)}
                        aria-label={`Pilih shipment ${ticket.shipment}`}
                        className="mt-0.5 h-4 w-4 shrink-0 cursor-pointer accent-[#1E40AF]"
                      />

                      <div
                        onClick={() => toggleSelect(ticket.id)}
                        className="min-w-0 flex-1 cursor-pointer"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex min-w-0 items-center gap-1.5">
                            <span className="truncate font-mono text-xs font-bold text-slate-900">
                              {ticket.shipment}
                            </span>
                            <button
                              type="button"
                              onClick={(e) => copyShipment(e, ticket)}
                              title="Salin No. Shipment"
                              className="inline-flex shrink-0 items-center rounded p-0.5 text-slate-400 hover:bg-white hover:text-slate-700"
                            >
                              {copiedId === ticket.id ? (
                                <Check className="h-3 w-3 text-emerald-600" />
                              ) : (
                                <Copy className="h-3 w-3" />
                              )}
                            </button>
                            {urgent && (
                              <span className="shrink-0 rounded bg-red-100 px-1.5 py-0.5 text-[10px] font-bold text-red-700">
                                {ticket.sla}
                              </span>
                            )}
                          </div>

                          <SyncSourceBadge
                            status={ticket.status}
                            updatedBy={ticket.updated_by}
                          />
                        </div>

                        <p className="mt-0.5 truncate text-xs font-medium text-slate-700">
                          {ticket.nama_konsumen || "-"}
                          <span className="text-[11px] font-normal text-slate-400">
                            {" "}
                            • Jam {ticket.last_jam || ticket.jam}
                            {(ticket.jam_count ?? 1) > 1
                              ? ` (${ticket.jam_count}x)`
                              : ""}
                            {ticket.payment ? ` • ${ticket.payment}` : ""}
                            {ticket.status_order_pusat
                              ? ` • ${ticket.status_order_pusat}`
                              : ""}
                          </span>
                        </p>

                        {(!unreported || ticket.previous_report_summary) && (
                          <p className="mt-1 text-[11px] text-slate-600">
                            Status: <strong>{ticket.status}</strong>
                            {ticket.updated_by ? ` • ${ticket.updated_by}` : ""}
                            {ticket.previous_report_summary
                              ? ` • Riwayat jam ${ticket.previous_report_summary.jam}: ${ticket.previous_report_summary.status}`
                              : ""}
                          </p>
                        )}
                      </div>
                    </div>

                    {/* Alasan SLA >1Jam: 2 Pilihan (Keterlambatan / Pembatalan) + Dropdown */}
                    <div className="mt-2.5 border-t border-slate-200/80 pt-2.5">
                      <p className="text-[11px] font-semibold text-slate-600">
                        Alasan SLA &gt;1Jam
                      </p>

                      <div className="mt-1.5 grid grid-cols-2 gap-2">
                        <button
                          type="button"
                          onClick={() =>
                            updateTicketDraft(ticket, {
                              reasonType: "KETERLAMBATAN",
                            })
                          }
                          className={`flex items-center justify-center gap-1.5 rounded-lg border px-2.5 py-2 text-xs font-bold transition-colors ${
                            draft.reasonType === "KETERLAMBATAN"
                              ? "border-[#DB2777] bg-[#FDF2F8] text-[#9D174D] ring-1 ring-[#DB2777]/25"
                              : "border-slate-300 bg-white text-slate-600 hover:bg-slate-50"
                          }`}
                        >
                          <span
                            className={`h-2 w-2 rounded-full ${
                              draft.reasonType === "KETERLAMBATAN"
                                ? "bg-[#DB2777]"
                                : "bg-slate-300"
                            }`}
                          />
                          <span>Keterlambatan</span>
                        </button>

                        <button
                          type="button"
                          onClick={() =>
                            updateTicketDraft(ticket, {
                              reasonType: "PEMBATALAN",
                            })
                          }
                          className={`flex items-center justify-center gap-1.5 rounded-lg border px-2.5 py-2 text-xs font-bold transition-colors ${
                            draft.reasonType === "PEMBATALAN"
                              ? "border-[#991B1B] bg-[#FEF2F2] text-[#991B1B] ring-1 ring-[#991B1B]/25"
                              : "border-slate-300 bg-white text-slate-600 hover:bg-slate-50"
                          }`}
                        >
                          <span
                            className={`h-2 w-2 rounded-full ${
                              draft.reasonType === "PEMBATALAN"
                                ? "bg-[#991B1B]"
                                : "bg-slate-300"
                            }`}
                          />
                          <span>Pembatalan</span>
                        </button>
                      </div>

                      <div className="mt-2 space-y-1.5">
                        <select
                          aria-label={
                            draft.reasonType === "PEMBATALAN"
                              ? `Dropdown Pembatalan ${ticket.shipment}`
                              : `Dropdown Grouping Kendala ${ticket.shipment}`
                          }
                          value={draft.category}
                          onChange={(e) =>
                            updateTicketDraft(ticket, {
                              category: e.target.value,
                            })
                          }
                          className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs font-semibold text-slate-900 focus:border-[#1E40AF] focus:outline-none focus:ring-2 focus:ring-[#1E40AF]/15"
                        >
                          <option value="">
                            {draft.reasonType === "PEMBATALAN"
                              ? "-- Pilih Alasan Pembatalan --"
                              : "-- Pilih Grouping Kendala --"}
                          </option>
                          {hasCustomExisting && (
                            <option value={draft.category}>
                              {draft.category}
                            </option>
                          )}
                          {dropdownItems.map((label) => (
                            <option key={label} value={label}>
                              {label}
                            </option>
                          ))}
                        </select>

                        <input
                          type="text"
                          value={draft.note}
                          onChange={(e) =>
                            updateTicketDraft(ticket, { note: e.target.value })
                          }
                          placeholder={
                            draft.reasonType === "PEMBATALAN"
                              ? "Catatan pembatalan singkat (opsional)"
                              : "Catatan keterlambatan singkat (opsional)"
                          }
                          maxLength={300}
                          className="w-full rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs text-slate-800 placeholder:text-slate-400 focus:border-[#1E40AF] focus:outline-none"
                        />
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>

        {errorMsg && (
          <div className="flex items-start gap-2 rounded-xl border border-red-200 bg-red-50 px-3.5 py-3 text-xs font-semibold text-red-700">
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
            <span>{errorMsg}</span>
          </div>
        )}

        <button
          type="submit"
          disabled={saving || loading}
          className="flex w-full items-center justify-center gap-2 rounded-xl bg-[#1E40AF] px-4 py-3.5 text-sm font-bold text-white shadow-sm transition-colors hover:bg-[#1E3A8A] disabled:opacity-50"
        >
          {saving ? (
            <Loader2 className="h-4 w-4 animate-spin" />
          ) : (
            <Send className="h-4 w-4" />
          )}
          <span>
            {saving
              ? "Mengirim Laporan..."
              : `Kirim Laporan (${selectedIds.length} Shipment)`}
          </span>
        </button>
      </form>
    </div>
  );
}
