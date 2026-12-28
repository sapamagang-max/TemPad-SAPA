"use client";

import { useEffect, useMemo, useState } from "react";
import {
  AlertCircle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock,
  Copy,
  Image as ImageIcon,
  Info,
  Loader2,
  Plus,
  Save,
  ShieldCheck,
  Tag,
  Upload,
} from "lucide-react";
import {
  AC_ORDER_STATUS_OPTIONS,
  buildSistemSapaPayloadFromAcSheet,
  extractTokoReqBatalInfo,
  filterAcDeliveryGroupingOptions,
  getAcStatusMeta,
  isTagiOrderType,
  isTokoReqBatalPendingAc,
  parseTicketToAcSpreadsheet,
  REQ_BATAL_INFO_TEXT,
  requiresCategoryForStatus,
  resolvePicProgressForAc,
  type AcOrderStatus,
} from "@/lib/ac-am-status";
import {
  EMPTY_SAVED_PROOF,
  hasValidProofAuthorization,
  ProofAuthorizationDrawer,
  type SavedProofMeta,
  type SaveProofRequestPayload,
} from "@/components/ProofAuthorizationDrawer";
import type { AcSpreadsheetSavePayload } from "@/components/AcAmSpreadsheet";
import type { ManualTicketDraftForProof } from "@/components/AddAcTicketModal";
import { SlaBadge } from "@/components/SlaBadge";
import type {
  DropdownOptionItem,
  MonitoringTicket,
  PublicWorkflowNode,
} from "@/types/database";

interface MobileCardDraft {
  statusPesanan: AcOrderStatus;
  kategoriAlasan: string;
  deskripsi: string;
}

interface AcAmMobileCardsProps {
  tickets: MonitoringTicket[];
  groupingOptions: DropdownOptionItem[];
  reqBatalOptions: DropdownOptionItem[];
  workflowNodes?: PublicWorkflowNode[];
  onAddReqBatalOption: (label: string) => Promise<DropdownOptionItem>;
  onSaveRow: (
    ticket: MonitoringTicket,
    payload: AcSpreadsheetSavePayload
  ) => Promise<void>;
  proofsByKey: Record<string, SavedProofMeta>;
  googleDriveReady?: boolean;
  onSaveProof: (
    ticket: MonitoringTicket,
    payload: SaveProofRequestPayload
  ) => Promise<SavedProofMeta>;
  referenceDate?: string;
  supervisorName?: string;
  isCompletedSection?: boolean;
  pendingAutoProofDraft?: ManualTicketDraftForProof | null;
  onConsumedAutoProofDraft?: () => void;
}

function getTicketProofKey(ticket: MonitoringTicket): string {
  return `${ticket.tanggal}|${ticket.tipe}|${ticket.shipment}`;
}

function getStatusSelectTone(status: AcOrderStatus): string {
  switch (status) {
    case "REQ BATAL":
      return "border-red-400 bg-red-50 text-red-900 focus:border-red-600";
    case "AKAN DIKIRIM":
      return "border-emerald-300 bg-emerald-50/70 text-emerald-900 focus:border-emerald-600";
    case "SELESAI KIRIM":
      return "border-emerald-500 bg-emerald-50 text-emerald-950 focus:border-emerald-700";
    case "BARANG DARI DC BELUM DIKIRIM":
      return "border-slate-400 bg-slate-100 text-slate-900 focus:border-slate-600";
    case "BARANG SUDAH DITERIMA TIDAK BISA POD":
      return "border-rose-300 bg-rose-50 text-rose-900 focus:border-rose-600";
    case "SUDAH BATAL":
      return "border-purple-400 bg-purple-50 text-purple-900 focus:border-purple-600";
    case "SUDAH DIKIRIM":
      return "border-emerald-500 bg-emerald-50 text-emerald-900 focus:border-emerald-700";
    default:
      return "border-slate-300 bg-white text-slate-700 focus:border-[#107C41]";
  }
}

export function AcAmMobileCards({
  tickets,
  groupingOptions,
  reqBatalOptions,
  workflowNodes = [],
  onAddReqBatalOption,
  onSaveRow,
  proofsByKey,
  googleDriveReady = true,
  onSaveProof,
  referenceDate,
  supervisorName,
  isCompletedSection = false,
  pendingAutoProofDraft = null,
  onConsumedAutoProofDraft,
}: AcAmMobileCardsProps) {
  const [drafts, setDrafts] = useState<Record<number, MobileCardDraft>>({});
  const [expandedId, setExpandedId] = useState<number | null>(null);
  const [expandAllMode, setExpandAllMode] = useState(false);

  const [drawerTicketId, setDrawerTicketId] = useState<number | null>(null);
  const [validationBanner, setValidationBanner] = useState<string | null>(null);
  const [savingIds, setSavingIds] = useState<Record<number, boolean>>({});
  const [savedIds, setSavedIds] = useState<Record<number, boolean>>({});
  const [savingAll, setSavingAll] = useState(false);
  const [copiedId, setCopiedId] = useState<number | null>(null);

  const [addingForTicketId, setAddingForTicketId] = useState<number | null>(null);
  const [newReasonText, setNewReasonText] = useState("");
  const [addingReason, setAddingReason] = useState(false);
  const [addReasonError, setAddReasonError] = useState<string | null>(null);

  const deliveryGroupingOptions = useMemo(
    () => filterAcDeliveryGroupingOptions(groupingOptions),
    [groupingOptions]
  );

  // Urutkan agar REQ BATAL Anak Toko selalu di paling atas
  const orderedTickets = useMemo(() => {
    return [...tickets].sort((a, b) => {
      const aToko = isTokoReqBatalPendingAc(a) ? 0 : 1;
      const bToko = isTokoReqBatalPendingAc(b) ? 0 : 1;
      return aToko - bToko;
    });
  }, [tickets]);

  useEffect(() => {
    if (!pendingAutoProofDraft) return;
    const found = tickets.some((t) => t.id === pendingAutoProofDraft.ticketId);
    if (!found) return;
    const id = window.setTimeout(() => {
      setDrafts((prev) => ({
        ...prev,
        [pendingAutoProofDraft.ticketId]: {
          statusPesanan: pendingAutoProofDraft.statusPesanan,
          kategoriAlasan: pendingAutoProofDraft.kategoriAlasan,
          deskripsi: pendingAutoProofDraft.deskripsi,
        },
      }));
      setExpandedId(pendingAutoProofDraft.ticketId);
      setDrawerTicketId(pendingAutoProofDraft.ticketId);
      onConsumedAutoProofDraft?.();
    }, 0);
    return () => window.clearTimeout(id);
  }, [pendingAutoProofDraft, tickets, onConsumedAutoProofDraft]);

  function getRowValues(ticket: MonitoringTicket): MobileCardDraft {
    return drafts[ticket.id] ?? parseTicketToAcSpreadsheet(ticket);
  }

  function isTicketFromYesterday(ticket: MonitoringTicket): boolean {
    return Boolean(referenceDate && ticket.tanggal && ticket.tanggal < referenceDate);
  }

  function getTicketProof(ticket: MonitoringTicket): SavedProofMeta | undefined {
    return proofsByKey[getTicketProofKey(ticket)];
  }

  function updateDraft(ticket: MonitoringTicket, patch: Partial<MobileCardDraft>) {
    setDrafts((prev) => {
      const current = prev[ticket.id] ?? parseTicketToAcSpreadsheet(ticket);
      return {
        ...prev,
        [ticket.id]: { ...current, ...patch },
      };
    });
    setSavedIds((prev) => {
      if (!prev[ticket.id]) return prev;
      const next = { ...prev };
      delete next[ticket.id];
      return next;
    });
  }

  function handleSelectStatus(ticket: MonitoringTicket, nextStatus: AcOrderStatus) {
    const current = getRowValues(ticket);
    const nextMeta = getAcStatusMeta(nextStatus);
    const prevMeta = getAcStatusMeta(current.statusPesanan);

    let nextKategori = current.kategoriAlasan;
    if (!nextMeta || nextMeta.needsCategory === "NONE") {
      nextKategori = "";
    } else if (prevMeta && prevMeta.needsCategory !== nextMeta.needsCategory) {
      nextKategori = "";
    }

    updateDraft(ticket, {
      statusPesanan: nextStatus,
      kategoriAlasan: nextKategori,
    });
    setValidationBanner(null);
  }

  async function saveSingleTicket(
    ticket: MonitoringTicket,
    overrideProof?: SavedProofMeta
  ) {
    const row = getRowValues(ticket);
    if (!row.statusPesanan) return;

    if (
      requiresCategoryForStatus(row.statusPesanan) &&
      !row.kategoriAlasan.trim()
    ) {
      setExpandedId(ticket.id);
      setValidationBanner(
        `Shipment ${ticket.shipment} (${row.statusPesanan}) wajib memilih ${
          row.statusPesanan === "REQ BATAL"
            ? "Alasan REQ BATAL"
            : "Kategori / Grouping"
        } terlebih dahulu.`
      );
      return;
    }

    const currentProof = overrideProof ?? getTicketProof(ticket);
    if (
      row.statusPesanan === "REQ BATAL" &&
      !hasValidProofAuthorization(currentProof)
    ) {
      setExpandedId(ticket.id);
      setValidationBanner(
        `Shipment ${ticket.shipment} (REQ BATAL) wajib melampirkan Bukti Foto atau mencentang Persetujuan Otorisasi.`
      );
      setDrawerTicketId(ticket.id);
      return;
    }

    setValidationBanner(null);
    setSavingIds((prev) => ({ ...prev, [ticket.id]: true }));
    try {
      const payload = buildSistemSapaPayloadFromAcSheet(row);
      await onSaveRow(ticket, payload);
      setDrafts((prev) => {
        const next = { ...prev };
        delete next[ticket.id];
        return next;
      });
      setSavedIds((prev) => ({ ...prev, [ticket.id]: true }));
      // Otomatis tutup baris setelah tersimpan agar langsung lanjut ke baris berikutnya
      setExpandedId((cur) => (cur === ticket.id ? null : cur));
    } finally {
      setSavingIds((prev) => ({ ...prev, [ticket.id]: false }));
    }
  }

  const dirtyTickets = useMemo(() => {
    return orderedTickets.filter((t) => {
      const d = drafts[t.id];
      return Boolean(d && d.statusPesanan);
    });
  }, [orderedTickets, drafts]);

  async function saveAllDirty() {
    if (dirtyTickets.length === 0) return;

    const missingCategoryTicket = dirtyTickets.find((t) => {
      const row = getRowValues(t);
      return (
        requiresCategoryForStatus(row.statusPesanan) &&
        !row.kategoriAlasan.trim()
      );
    });

    if (missingCategoryTicket) {
      const missingRow = getRowValues(missingCategoryTicket);
      setExpandedId(missingCategoryTicket.id);
      setValidationBanner(
        `Shipment ${missingCategoryTicket.shipment} (${missingRow.statusPesanan}) wajib memilih ${
          missingRow.statusPesanan === "REQ BATAL"
            ? "Alasan REQ BATAL"
            : "Kategori / Grouping"
        } sebelum disimpan.`
      );
      return;
    }

    const missingProofTicket = dirtyTickets.find((t) => {
      const row = getRowValues(t);
      return (
        row.statusPesanan === "REQ BATAL" &&
        !hasValidProofAuthorization(getTicketProof(t))
      );
    });

    if (missingProofTicket) {
      setExpandedId(missingProofTicket.id);
      setValidationBanner(
        `Shipment ${missingProofTicket.shipment} berstatus REQ BATAL dan wajib melampirkan Bukti Foto atau Centang Persetujuan.`
      );
      setDrawerTicketId(missingProofTicket.id);
      return;
    }

    setValidationBanner(null);
    setSavingAll(true);
    try {
      for (const ticket of dirtyTickets) {
        await saveSingleTicket(ticket);
      }
    } finally {
      setSavingAll(false);
    }
  }

  async function handleCreateNewReason(ticket: MonitoringTicket) {
    const label = newReasonText.trim();
    if (label.length < 2) {
      setAddReasonError("Ketik minimal 2 huruf.");
      return;
    }
    setAddingReason(true);
    setAddReasonError(null);
    try {
      const created = await onAddReqBatalOption(label);
      updateDraft(ticket, { kategoriAlasan: created.label });
      setAddingForTicketId(null);
      setNewReasonText("");
    } catch (err) {
      setAddReasonError(
        err instanceof Error ? err.message : "Gagal menambah alasan baru."
      );
    } finally {
      setAddingReason(false);
    }
  }

  function copyShipment(ticket: MonitoringTicket) {
    navigator.clipboard?.writeText(ticket.shipment).catch(() => {});
    setCopiedId(ticket.id);
    window.setTimeout(() => {
      setCopiedId((cur) => (cur === ticket.id ? null : cur));
    }, 1200);
  }

  const drawerTicket =
    drawerTicketId !== null
      ? orderedTickets.find((t) => t.id === drawerTicketId) ?? null
      : null;
  const drawerRow = drawerTicket ? getRowValues(drawerTicket) : null;

  return (
    <div className="bg-[#F8FAFC]">
      {/* Bar Kontrol Ringkas Atas: Mode Daftar Padat vs Buka Semua */}
      <div className="flex items-center justify-between gap-2 border-b border-slate-200 bg-slate-50 px-3 py-1.5">
        <span className="font-mono text-[11px] font-bold text-slate-600">
          {orderedTickets.length} baris • ketuk baris untuk isi
        </span>
        <div className="inline-flex rounded-lg border border-slate-300 bg-white p-0.5 text-[11px] font-bold">
          <button
            type="button"
            onClick={() => setExpandAllMode(false)}
            className={`h-7 cursor-pointer rounded-md px-2 transition ${
              !expandAllMode
                ? "bg-[#107C41] text-white"
                : "text-slate-600"
            }`}
          >
            Ringkas
          </button>
          <button
            type="button"
            onClick={() => setExpandAllMode(true)}
            className={`h-7 cursor-pointer rounded-md px-2 transition ${
              expandAllMode
                ? "bg-[#107C41] text-white"
                : "text-slate-600"
            }`}
          >
            Buka Semua
          </button>
        </div>
      </div>

      {/* Banner Validasi REQ BATAL */}
      {validationBanner && (
        <div
          role="alert"
          className="m-2 flex items-start gap-2 rounded-lg border border-red-300 bg-red-50 px-3 py-2 text-xs font-bold text-red-800"
        >
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-red-600" aria-hidden="true" />
          <p className="leading-snug">{validationBanner}</p>
        </div>
      )}

      {/* Sticky Bar Simpan Semua */}
      {dirtyTickets.length > 0 && (
        <div className="sticky top-0 z-20 flex items-center justify-between gap-2 border-b border-emerald-300 bg-emerald-50 px-3 py-2">
          <p className="text-xs font-extrabold text-emerald-950">
            {dirtyTickets.length} baris siap disimpan
          </p>
          <button
            type="button"
            disabled={savingAll}
            onClick={() => void saveAllDirty()}
            className="inline-flex h-9 shrink-0 cursor-pointer items-center gap-1.5 rounded-lg bg-[#107C41] px-3 text-xs font-extrabold text-white active:bg-[#0B5A30] disabled:opacity-60"
          >
            {savingAll ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
            ) : (
              <Save className="h-3.5 w-3.5" aria-hidden="true" />
            )}
            <span>Simpan Semua ({dirtyTickets.length})</span>
          </button>
        </div>
      )}

      {/* Daftar Baris Ringkas Akordeon (7–9 baris muat dalam 1 layar HP!) */}
      <div className="divide-y divide-slate-200 bg-white">
        {orderedTickets.map((ticket, idx) => {
          const row = getRowValues(ticket);
          const statusMeta = getAcStatusMeta(row.statusPesanan);
          const isYesterday = isTicketFromYesterday(ticket);
          const proof = getTicketProof(ticket);
          const hasValidProof = hasValidProofAuthorization(proof);
          const isReqBatal = row.statusPesanan === "REQ BATAL";
          const needsProofWarning = isReqBatal && !hasValidProof;
          const isDirty = Boolean(drafts[ticket.id]);
          const isSaving = Boolean(savingIds[ticket.id]);
          const isJustSaved = Boolean(savedIds[ticket.id]);
          const isProcessedByHo =
            row.statusPesanan === "SUDAH BATAL" ||
            row.statusPesanan === "SUDAH DIKIRIM";
          const picProgress = resolvePicProgressForAc(ticket, workflowNodes);

          const categoryChoices =
            statusMeta?.needsCategory === "REQ_BATAL"
              ? reqBatalOptions
              : statusMeta?.needsCategory === "GROUPING"
                ? deliveryGroupingOptions
                : [];

          const showCategoryPicker =
            statusMeta?.needsCategory === "REQ_BATAL" ||
            statusMeta?.needsCategory === "GROUPING";
          const missingRequiredCategory =
            requiresCategoryForStatus(row.statusPesanan) &&
            !row.kategoriAlasan.trim();
          const hasOverlaidPic =
            !isDirty && Boolean(picProgress && picProgress.state !== "WAITING");
          const isWaitingPic = !isDirty && picProgress?.state === "WAITING";
          const needsAcAction =
            hasOverlaidPic && Boolean(picProgress?.needsAcAction);
          const tokoReqInfo = extractTokoReqBatalInfo(ticket);
          const isTokoReq = tokoReqInfo.isTokoReqBatal;
          const hasTokoReport = Boolean(
            ticket.updated_by?.trim().toUpperCase().startsWith("TOKO:")
          );

          const isExpanded = expandAllMode || expandedId === ticket.id;

          // Ringkasan 1-baris status untuk header akordeon
          const compactStatusLabel = hasOverlaidPic && picProgress
            ? picProgress.label
            : statusMeta
              ? statusMeta.label
              : "Belum";

          const compactStatusClass = isDirty
            ? "bg-amber-100 text-amber-900 border-amber-300"
            : hasOverlaidPic && picProgress
              ? picProgress.pillClass
              : statusMeta
                ? statusMeta.pillClass
                : "bg-slate-100 text-slate-600 border-slate-200";

          const previewNote = isTokoReq
            ? `Alasan Toko: ${tokoReqInfo.alasan || "Pembatalan"}${tokoReqInfo.catatan ? ` — ${tokoReqInfo.catatan}` : ""}`
            : row.kategoriAlasan || row.deskripsi || ticket.nama_konsumen || "-";

          return (
            <article
              key={ticket.id}
              className={`relative transition-colors ${
                isTokoReq
                  ? "border-l-[4px] border-l-[#E31E24] bg-rose-50/35"
                  : isDirty
                    ? "border-l-[4px] border-l-[#107C41] bg-emerald-50/25"
                    : needsAcAction
                      ? "border-l-[4px] border-l-orange-500 bg-orange-50/25"
                      : isCompletedSection
                        ? "bg-emerald-50/15"
                        : "bg-white"
              }`}
            >
              {/* STIKER MENEMPEL KHUSUS REQ BATAL ANAK TOKO */}
              {isTokoReq && (
                <div className="flex items-center justify-between gap-2 bg-[#E31E24] px-3 py-1 text-[10.5px] font-extrabold text-white">
                  <span className="inline-flex min-w-0 items-center gap-1 truncate">
                    <Tag className="h-3 w-3 shrink-0" aria-hidden="true" />
                    <span className="truncate">
                      REQ BATAL TOKO ({tokoReqInfo.pelapor})
                      {tokoReqInfo.alasan ? ` • ${tokoReqInfo.alasan}` : ""}
                    </span>
                  </span>
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      setDrawerTicketId(ticket.id);
                    }}
                    className="shrink-0 cursor-pointer rounded bg-[#FFD100] px-2 py-0.5 text-[10px] font-black text-slate-950 active:bg-amber-300"
                  >
                    Validasi Bukti
                  </button>
                </div>
              )}

              {/* HEADER BARIS RINGKAS (~62px — 1 ketukan untuk buka/tutup form) */}
              <div
                role="button"
                tabIndex={0}
                aria-expanded={isExpanded}
                onClick={() =>
                  setExpandedId((cur) => (cur === ticket.id ? null : ticket.id))
                }
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    setExpandedId((cur) => (cur === ticket.id ? null : ticket.id));
                  }
                }}
                className="flex min-h-[60px] cursor-pointer items-center justify-between gap-2 px-3 py-2 active:bg-slate-50"
              >
                <div className="min-w-0 flex-1 space-y-1">
                  {/* Baris 1: #No + Kode Toko + Nama Toko + SLA */}
                  <div className="flex items-center gap-1.5">
                    <span className="shrink-0 font-mono text-[10px] font-bold text-slate-400">
                      {idx + 1}.
                    </span>
                    <span className="shrink-0 rounded bg-[#00529B] px-1.5 py-0.25 font-mono text-[10.5px] font-extrabold text-white">
                      {ticket.kode_toko || "-"}
                    </span>
                    <span className="min-w-0 flex-1 truncate text-xs font-extrabold text-slate-900">
                      {ticket.nama_toko || "Manual AC/AM"}
                    </span>
                    {isYesterday && (
                      <span className="shrink-0 rounded bg-amber-100 px-1 py-0.25 text-[9.5px] font-extrabold text-amber-900">
                        H-1
                      </span>
                    )}
                    {(ticket.sla || ticket.day_sla) && (
                      <span className="shrink-0">
                        <SlaBadge
                          sla={ticket.sla}
                          daySla={ticket.day_sla}
                          tanggal={ticket.tanggal}
                          shipment={ticket.shipment}
                          shipDate={ticket.ship_date}
                          orderType={ticket.order_type}
                          muted={isCompletedSection}
                        />
                      </span>
                    )}
                  </div>

                  {/* Baris 2: Shipment + Stiker TAG I + Preview Info Toko / Alasan + Status */}
                  <div className="flex items-center justify-between gap-2 text-[11px]">
                    <div className="flex min-w-0 items-center gap-1.5">
                      <span className="shrink-0 font-mono font-bold text-slate-700">
                        {ticket.shipment}
                      </span>
                      {isTagiOrderType(ticket.order_type) && (
                        <span
                          title="Order Type: TAG I"
                          className="inline-flex shrink-0 -rotate-1 items-center rounded border border-indigo-900 bg-indigo-600 px-1.5 py-0.25 text-[9px] font-black tracking-wide text-white"
                        >
                          TAG I
                        </span>
                      )}
                      {hasTokoReport && !isTokoReq && (
                        <span className="shrink-0 rounded bg-sky-100 px-1 py-0.25 text-[9.5px] font-extrabold text-[#00529B]">
                          TOKO
                        </span>
                      )}
                      <span className="min-w-0 truncate text-slate-500">
                        • {previewNote}
                      </span>
                    </div>
                  </div>
                </div>

                {/* Sisi Kanan: Status Pill Ringkas + Chevron */}
                <div className="flex shrink-0 flex-col items-end gap-1">
                  <span
                    className={`max-w-[106px] truncate rounded border px-1.5 py-0.5 text-[10px] font-extrabold leading-none ${compactStatusClass}`}
                  >
                    {isJustSaved && !isDirty ? "✓ Tersimpan" : compactStatusLabel}
                  </span>
                  {isExpanded ? (
                    <ChevronUp className="h-4 w-4 text-slate-400" aria-hidden="true" />
                  ) : (
                    <ChevronDown className="h-4 w-4 text-slate-400" aria-hidden="true" />
                  )}
                </div>
              </div>

              {/* BODY FORM (Hanya tampil saat baris diketuk / mode Buka Semua) */}
              {isExpanded && (
                <div className="space-y-2.5 border-t border-slate-200/80 bg-slate-50/70 px-3 py-2.5">
                  {/* Meta singkat + Copy Shipment */}
                  <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-600">
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        onClick={() => copyShipment(ticket)}
                        className="inline-flex h-7 items-center gap-1 rounded border border-slate-300 bg-white px-2 font-mono text-[11px] font-bold text-slate-900 active:bg-slate-100"
                      >
                        <span>{ticket.shipment}</span>
                        {copiedId === ticket.id ? (
                          <Check className="h-3 w-3 text-[#107C41]" />
                        ) : (
                          <Copy className="h-3 w-3 text-slate-400" />
                        )}
                      </button>
                      <span className="font-semibold text-slate-800">
                        {ticket.nama_konsumen || "-"}
                      </span>
                      <span className="inline-flex items-center gap-0.5 font-mono text-slate-500">
                        <Clock className="h-3 w-3" />
                        {(ticket.last_jam ?? ticket.jam).replace(/\./g, ":")}
                      </span>
                      <span className="rounded bg-slate-200 px-1.5 py-0.25 text-[10px] font-extrabold text-slate-700">
                        {ticket.tipe}
                      </span>
                    </div>
                  </div>

                  {/* Info Lengkap Anak Toko (Jika Anak Toko sudah melapor) */}
                  {(hasTokoReport || isTokoReq) && (
                    <div
                      className={`rounded-lg border px-2.5 py-2 text-[11.5px] ${
                        isTokoReq
                          ? "border-rose-200 bg-rose-50 text-rose-950"
                          : "border-sky-200 bg-sky-50 text-slate-800"
                      }`}
                    >
                      <p className="font-extrabold">
                        Isi Laporan Anak Toko:{" "}
                        <span className="font-bold">
                          {ticket.updated_by || ticket.nama_pejabat || "Toko"}
                        </span>
                      </p>
                      <p className="mt-0.5 leading-snug">
                        <strong>Alasan:</strong>{" "}
                        {tokoReqInfo.alasan || ticket.grouping || "-"}
                        {tokoReqInfo.catatan || ticket.kendala ? (
                          <>
                            {" "}
                            • <strong>Ket:</strong>{" "}
                            {tokoReqInfo.catatan || ticket.kendala}
                          </>
                        ) : null}
                      </p>
                    </div>
                  )}

                  {/* Feedback PIC HO bila butuh tindak lanjut */}
                  {hasOverlaidPic && picProgress && needsAcAction && (
                    <div className="flex items-start gap-1.5 rounded-lg border border-orange-300 bg-orange-50 px-2.5 py-1.5 text-[11px] font-bold text-orange-950">
                      <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-orange-600" />
                      <span>
                        PIC HO ({picProgress.picName || "HO"}): {picProgress.label} — butuh tindak lanjut / ajukan ulang.
                      </span>
                    </div>
                  )}

                  {/* 1. Status Pesanan */}
                  <div>
                    <div className="mb-1 flex items-center justify-between">
                      <label
                        htmlFor={`mobile-status-${ticket.id}`}
                        className="text-[10.5px] font-extrabold uppercase text-slate-500"
                      >
                        Status Pesanan
                      </label>
                      {isWaitingPic && (
                        <span className="rounded bg-amber-100 px-1.5 py-0.25 text-[10px] font-bold text-amber-900">
                          Menunggu PIC HO
                        </span>
                      )}
                    </div>
                    <select
                      id={`mobile-status-${ticket.id}`}
                      value={isProcessedByHo ? "" : row.statusPesanan}
                      onChange={(e) =>
                        handleSelectStatus(ticket, e.target.value as AcOrderStatus)
                      }
                      className={`h-11 w-full rounded-lg border px-2.5 text-sm font-extrabold focus:outline-none ${getStatusSelectTone(
                        row.statusPesanan
                      )}`}
                    >
                      <option value="">
                        {hasOverlaidPic && picProgress
                          ? `${picProgress.label} (Ubah / Ajukan ulang...)`
                          : "— Pilih Status Pesanan —"}
                      </option>
                      {AC_ORDER_STATUS_OPTIONS.map((opt) => (
                        <option key={opt.value} value={opt.value}>
                          {opt.label}
                        </option>
                      ))}
                    </select>
                    {!row.statusPesanan && (
                      <p className="mt-1 flex items-center gap-1 text-[10.5px] font-semibold text-[#00529B]">
                        <Info className="h-3 w-3 shrink-0" />
                        <span>{REQ_BATAL_INFO_TEXT}</span>
                      </p>
                    )}
                  </div>

                  {/* 2. Kategori / Alasan (Wajib bila relevan) */}
                  {showCategoryPicker && (
                    <div>
                      <div className="mb-1 flex items-center justify-between">
                        <label
                          htmlFor={`mobile-cat-${ticket.id}`}
                          className="inline-flex items-center gap-1 text-[10.5px] font-extrabold uppercase text-slate-500"
                        >
                          <span>
                            {statusMeta?.needsCategory === "REQ_BATAL"
                              ? "Alasan REQ BATAL"
                              : "Kategori / Grouping"}
                          </span>
                          <span className="rounded bg-red-600 px-1 text-[9px] text-white">
                            WAJIB
                          </span>
                        </label>
                        {statusMeta?.needsCategory === "REQ_BATAL" &&
                          addingForTicketId !== ticket.id && (
                            <button
                              type="button"
                              onClick={() => {
                                setAddingForTicketId(ticket.id);
                                setNewReasonText("");
                                setAddReasonError(null);
                              }}
                              className="inline-flex items-center gap-0.5 text-[11px] font-bold text-[#107C41]"
                            >
                              <Plus className="h-3 w-3" />
                              <span>Tambah</span>
                            </button>
                          )}
                      </div>

                      <select
                        id={`mobile-cat-${ticket.id}`}
                        value={row.kategoriAlasan}
                        onChange={(e) =>
                          updateDraft(ticket, { kategoriAlasan: e.target.value })
                        }
                        className={`h-11 w-full rounded-lg border px-2.5 text-sm font-semibold text-slate-900 focus:border-[#107C41] focus:outline-none ${
                          missingRequiredCategory
                            ? "border-red-400 bg-red-50"
                            : "border-slate-300 bg-white"
                        }`}
                      >
                        <option value="">
                          — Pilih{" "}
                          {statusMeta?.needsCategory === "REQ_BATAL"
                            ? "Alasan Pembatalan"
                            : "Kategori / Grouping"}{" "}
                          —
                        </option>
                        {row.kategoriAlasan &&
                          !categoryChoices.some(
                            (o) =>
                              o.label.toLowerCase() ===
                              row.kategoriAlasan.toLowerCase()
                          ) && (
                            <option value={row.kategoriAlasan}>
                              {row.kategoriAlasan}
                            </option>
                          )}
                        {categoryChoices.map((opt) => (
                          <option key={opt.id} value={opt.label}>
                            {opt.label}
                          </option>
                        ))}
                      </select>

                      {addingForTicketId === ticket.id && (
                        <div className="mt-1.5 flex gap-1.5">
                          <input
                            type="text"
                            value={newReasonText}
                            onChange={(e) => setNewReasonText(e.target.value)}
                            placeholder="Alasan REQ BATAL baru..."
                            maxLength={80}
                            className="h-10 min-w-0 flex-1 rounded-lg border border-slate-300 bg-white px-2.5 text-xs font-semibold"
                          />
                          <button
                            type="button"
                            disabled={addingReason}
                            onClick={() => void handleCreateNewReason(ticket)}
                            className="h-10 rounded-lg bg-[#107C41] px-3 text-xs font-bold text-white"
                          >
                            Simpan
                          </button>
                          <button
                            type="button"
                            onClick={() => setAddingForTicketId(null)}
                            className="h-10 rounded-lg border border-slate-300 bg-white px-2.5 text-xs font-bold text-slate-600"
                          >
                            Batal
                          </button>
                        </div>
                      )}
                      {addReasonError && (
                        <p className="mt-1 text-[11px] font-bold text-red-600">
                          {addReasonError}
                        </p>
                      )}
                    </div>
                  )}

                  {/* 3. Deskripsi 1-Baris + Bukti Foto + Tombol Simpan Sejajar */}
                  <input
                    type="text"
                    value={row.deskripsi}
                    onChange={(e) =>
                      updateDraft(ticket, { deskripsi: e.target.value })
                    }
                    placeholder="Keterangan / kendala singkat (opsional)..."
                    className="h-11 w-full rounded-lg border border-slate-300 bg-white px-3 text-sm font-medium text-slate-900 placeholder:text-slate-400 focus:border-[#107C41] focus:outline-none"
                  />

                  <div className="grid grid-cols-2 gap-2">
                    <button
                      type="button"
                      onClick={() => setDrawerTicketId(ticket.id)}
                      className={`flex h-11 cursor-pointer items-center justify-center gap-1.5 rounded-lg border px-2.5 text-xs font-extrabold ${
                        needsProofWarning
                          ? "border-red-400 bg-red-50 text-red-800"
                          : hasValidProof
                            ? "border-emerald-300 bg-emerald-50 text-emerald-900"
                            : "border-slate-300 bg-white text-slate-700"
                      }`}
                    >
                      {proof?.hasImage ? (
                        <ImageIcon className="h-4 w-4 text-[#00529B]" />
                      ) : proof?.approvedWithoutImage ? (
                        <ShieldCheck className="h-4 w-4 text-[#107C41]" />
                      ) : (
                        <Upload className="h-4 w-4" />
                      )}
                      <span className="truncate">
                        {proof?.hasImage
                          ? "Bukti Foto ✓"
                          : proof?.approvedWithoutImage
                            ? "Disetujui ✓"
                            : needsProofWarning
                              ? "Wajib Bukti!"
                              : "Upload Bukti"}
                      </span>
                    </button>

                    <button
                      type="button"
                      disabled={!row.statusPesanan || isSaving}
                      onClick={() => void saveSingleTicket(ticket)}
                      className={`flex h-11 cursor-pointer items-center justify-center gap-1.5 rounded-lg px-3 text-xs font-extrabold disabled:opacity-45 ${
                        isDirty || isTokoReq
                          ? "bg-[#107C41] text-white active:bg-[#0B5A30]"
                          : isJustSaved
                            ? "border border-emerald-300 bg-emerald-50 text-[#107C41]"
                            : "bg-slate-900 text-white"
                      }`}
                    >
                      {isSaving ? (
                        <Loader2 className="h-4 w-4 animate-spin" />
                      ) : isJustSaved && !isDirty ? (
                        <>
                          <CheckCircle2 className="h-4 w-4" />
                          <span>Tersimpan</span>
                        </>
                      ) : (
                        <>
                          <Save className="h-4 w-4" />
                          <span>Simpan</span>
                        </>
                      )}
                    </button>
                  </div>
                </div>
              )}
            </article>
          );
        })}
      </div>

      {/* Side Drawer Bukti & Otorisasi */}
      <ProofAuthorizationDrawer
        key={
          drawerTicket
            ? `mobile-proof-${drawerTicket.id}-${getTicketProof(drawerTicket)?.updatedAt ?? "new"}`
            : "mobile-proof-closed"
        }
        open={Boolean(drawerTicket)}
        ticket={drawerTicket}
        statusPesanan={drawerRow?.statusPesanan ?? ""}
        kategoriAlasan={drawerRow?.kategoriAlasan ?? ""}
        isYesterday={drawerTicket ? isTicketFromYesterday(drawerTicket) : false}
        supervisorName={supervisorName}
        googleDriveReady={googleDriveReady}
        initialProof={
          drawerTicket
            ? getTicketProof(drawerTicket) ?? EMPTY_SAVED_PROOF
            : EMPTY_SAVED_PROOF
        }
        onClose={() => setDrawerTicketId(null)}
        onSaveProof={async (payload, saveRowImmediately) => {
          if (!drawerTicket) return;
          const savedMeta = await onSaveProof(drawerTicket, payload);
          setValidationBanner(null);
          setDrawerTicketId(null);
          const shouldAutoPromoteTokoReq =
            isTokoReqBatalPendingAc(drawerTicket) &&
            hasValidProofAuthorization(savedMeta);
          if (saveRowImmediately || shouldAutoPromoteTokoReq) {
            await saveSingleTicket(drawerTicket, savedMeta);
          }
        }}
      />
    </div>
  );
}
