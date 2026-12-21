"use client";

import { useEffect, useMemo, useState } from "react";
import {
  AlertCircle,
  Check,
  CheckCircle2,
  Clock,
  Copy,
  Image as ImageIcon,
  Info,
  Loader2,
  Plus,
  Save,
  ShieldCheck,
  Store,
  Upload,
  User,
} from "lucide-react";
import {
  AC_ORDER_STATUS_OPTIONS,
  buildSistemSapaPayloadFromAcSheet,
  extractTokoReqBatalInfo,
  filterAcDeliveryGroupingOptions,
  getAcStatusMeta,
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
import { SyncSourceBadge } from "@/components/SyncSourceBadge";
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
  const [drawerTicketId, setDrawerTicketId] = useState<number | null>(null);
  const [validationBanner, setValidationBanner] = useState<string | null>(null);
  const [savingIds, setSavingIds] = useState<Record<number, boolean>>({});
  const [savedIds, setSavedIds] = useState<Record<number, boolean>>({});
  const [savingAll, setSavingAll] = useState(false);
  const [copiedId, setCopiedId] = useState<number | null>(null);

  // Inline tambah alasan REQ BATAL per kartu
  const [addingForTicketId, setAddingForTicketId] = useState<number | null>(null);
  const [newReasonText, setNewReasonText] = useState("");
  const [addingReason, setAddingReason] = useState(false);
  const [addReasonError, setAddReasonError] = useState<string | null>(null);

  // Filter Grouping Kendala agar opsi Pembatalan (seperti "Pembatalan Order") tidak muncul di status Kirim
  const deliveryGroupingOptions = useMemo(
    () => filterAcDeliveryGroupingOptions(groupingOptions),
    [groupingOptions]
  );

  // Buka otomatis drawer bukti saat AC/AM baru menambah baris manual berstatus REQ BATAL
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
      setValidationBanner(
        `Shipment ${ticket.shipment} (${row.statusPesanan}) wajib memilih ${
          row.statusPesanan === "REQ BATAL"
            ? "Alasan REQ BATAL"
            : "Kategori / Grouping"
        } terlebih dahulu sebelum disimpan.`
      );
      return;
    }

    const currentProof = overrideProof ?? getTicketProof(ticket);
    if (
      row.statusPesanan === "REQ BATAL" &&
      !hasValidProofAuthorization(currentProof)
    ) {
      setValidationBanner(
        `Shipment ${ticket.shipment} (REQ BATAL) wajib melampirkan Bukti Foto atau mencentang Persetujuan Otorisasi terlebih dahulu.`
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
    } finally {
      setSavingIds((prev) => ({ ...prev, [ticket.id]: false }));
    }
  }

  const dirtyTickets = useMemo(() => {
    return tickets.filter((t) => {
      const d = drafts[t.id];
      return Boolean(d && d.statusPesanan);
    });
  }, [tickets, drafts]);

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
      setValidationBanner(
        `Shipment ${missingProofTicket.shipment} berstatus REQ BATAL dan wajib melampirkan Bukti Foto atau Centang Persetujuan sebelum disimpan.`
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
      ? tickets.find((t) => t.id === drawerTicketId) ?? null
      : null;
  const drawerRow = drawerTicket ? getRowValues(drawerTicket) : null;

  return (
    <div className="bg-slate-100/75 p-2 sm:p-3">
      {/* Banner Validasi REQ BATAL */}
      {validationBanner && (
        <div
          role="alert"
          className="mb-2.5 flex items-start gap-2 rounded-xl border border-red-300 bg-red-50 px-3 py-2 text-xs font-bold text-red-800 shadow-2xs"
        >
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-red-600" aria-hidden="true" />
          <p className="leading-snug">{validationBanner}</p>
        </div>
      )}

      {/* Bar Sticky Simpan Semua jika ada perubahan */}
      {dirtyTickets.length > 0 && (
        <div className="sticky top-1.5 z-20 mb-2.5 flex items-center justify-between gap-2 rounded-xl border border-[#107C41]/40 bg-[#ECFDF5]/95 px-3 py-2 shadow-md backdrop-blur-xs">
          <div className="min-w-0">
            <p className="text-xs font-extrabold text-[#065F46]">
              {dirtyTickets.length} pesanan siap disimpan
            </p>
            <p className="text-[11px] font-medium text-emerald-700">
              Lengkapi bukti/kendala lalu ketuk Simpan.
            </p>
          </div>
          <button
            type="button"
            disabled={savingAll}
            onClick={() => void saveAllDirty()}
            className="inline-flex min-h-[38px] shrink-0 items-center gap-1.5 rounded-xl bg-[#107C41] px-3 text-xs font-extrabold text-white shadow-xs transition hover:bg-[#0B5A30] disabled:opacity-60"
          >
            {savingAll ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
            ) : (
              <Save className="h-3.5 w-3.5" aria-hidden="true" />
            )}
            <span>Simpan ({dirtyTickets.length})</span>
          </button>
        </div>
      )}

      {/* Daftar Kartu Pendingan Mobile — Ringkas & Muat Nyaman di 1 Layar HP */}
      <div className="grid grid-cols-1 gap-2.5 md:grid-cols-2">
        {tickets.map((ticket, idx) => {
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

          return (
            <article
              key={ticket.id}
              className={`overflow-hidden rounded-2xl border bg-white shadow-2xs transition-shadow ${
                isDirty
                  ? "border-[#107C41] ring-2 ring-[#107C41]/20"
                  : isTokoReq
                    ? "border-rose-400 ring-1 ring-rose-300/70"
                    : needsAcAction
                      ? "border-orange-400 ring-1 ring-orange-300/60"
                      : isYesterday
                        ? "border-amber-300"
                        : isCompletedSection
                          ? "border-emerald-200"
                          : "border-slate-200"
              }`}
            >
              {/* Header Kartu Ringkas (2 Baris Padat) */}
              <div
                className={`border-b px-3 py-2 ${
                  isTokoReq
                    ? "border-rose-200 bg-rose-50/80"
                    : isYesterday
                      ? "border-amber-200 bg-amber-50/75"
                      : isCompletedSection
                        ? "border-emerald-100 bg-emerald-50/50"
                        : "border-slate-100 bg-slate-50/85"
                }`}
              >
                {/* Baris 1: Index + Kode + Nama Toko + SLA */}
                <div className="flex items-center justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-1.5">
                    <span className="shrink-0 rounded bg-slate-200 px-1.5 py-0.5 font-mono text-[10px] font-extrabold text-slate-700">
                      #{idx + 1}
                    </span>
                    <span className="inline-flex shrink-0 items-center gap-0.5 rounded bg-[#00529B] px-1.5 py-0.5 font-mono text-[11px] font-extrabold text-white">
                      <Store className="h-2.5 w-2.5" aria-hidden="true" />
                      {ticket.kode_toko || "-"}
                    </span>
                    <h3 className="truncate text-xs font-extrabold text-slate-900 sm:text-sm">
                      {ticket.nama_toko || "Manual AC/AM"}
                    </h3>
                  </div>

                  <div className="flex shrink-0 items-center gap-1">
                    {isYesterday && (
                      <span className="rounded border border-amber-400 bg-amber-100 px-1.5 py-0.5 text-[9.5px] font-extrabold text-amber-900">
                        Kemarin
                      </span>
                    )}
                    {ticket.sla || ticket.day_sla ? (
                      <SlaBadge
                        sla={ticket.sla}
                        daySla={ticket.day_sla}
                        tanggal={ticket.tanggal}
                        shipment={ticket.shipment}
                        shipDate={ticket.ship_date}
                      />
                    ) : null}
                  </div>
                </div>

                {/* Baris 2: Shipment Copy + Konsumen + Jam + Tipe + Badge Status */}
                <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11.5px] text-slate-600">
                  <button
                    type="button"
                    onClick={() => copyShipment(ticket)}
                    aria-label={`Salin nomor shipment ${ticket.shipment}`}
                    className="inline-flex items-center gap-1 rounded-md border border-slate-200 bg-white px-2 py-0.5 font-mono text-[11px] font-extrabold text-slate-900 active:bg-slate-100"
                  >
                    <span>{ticket.shipment}</span>
                    {copiedId === ticket.id ? (
                      <Check className="h-3 w-3 text-[#107C41]" aria-hidden="true" />
                    ) : (
                      <Copy className="h-3 w-3 text-slate-400" aria-hidden="true" />
                    )}
                  </button>

                  <span className="inline-flex min-w-0 items-center gap-1 font-semibold text-slate-800">
                    <User className="h-3 w-3 shrink-0 text-slate-400" aria-hidden="true" />
                    <span className="truncate">{ticket.nama_konsumen || "-"}</span>
                  </span>

                  <span className="inline-flex items-center gap-0.5 font-mono text-[10.5px] font-bold text-slate-500">
                    <Clock className="h-2.5 w-2.5" aria-hidden="true" />
                    {(ticket.last_jam ?? ticket.jam).replace(/\./g, ":")}
                  </span>

                  <span
                    className={`rounded px-1.5 py-0.25 text-[10px] font-extrabold ${
                      ticket.tipe === "DS"
                        ? "bg-blue-100 text-[#00529B]"
                        : "bg-slate-200 text-slate-700"
                    }`}
                  >
                    {ticket.tipe}
                  </span>

                  {ticket.updated_by && (
                    <SyncSourceBadge
                      updatedBy={ticket.updated_by}
                      status={ticket.status}
                    />
                  )}

                  {isTokoReq && (
                    <span className="inline-flex items-center rounded border border-rose-300 bg-rose-100 px-1.5 py-0.25 text-[10px] font-extrabold text-rose-800">
                      REQ Order dari Anak Toko
                    </span>
                  )}
                </div>
              </div>

              {/* Body Form Ringkas (Dropdown-First — Tidak Panjang ke Bawah!) */}
              <div className="space-y-2.5 p-3">
                {isTokoReq && (
                  <div className="rounded-xl border border-rose-200 bg-rose-50/80 px-2.5 py-2 text-[11px] text-rose-950">
                    <p className="font-extrabold">
                      REQ Order dari Anak Toko ({tokoReqInfo.pelapor})
                      {tokoReqInfo.alasan ? ` • ${tokoReqInfo.alasan}` : ""}
                    </p>
                    <p className="mt-0.5 text-[10.5px] font-medium leading-snug text-rose-900/90">
                      Lampirkan Bukti / Otorisasi AC/AM agar pembatalan langsung masuk ke antrean HO. Jika dibiarkan tanpa validasi, pesanan tetap berstatus Selesai.
                    </p>
                  </div>
                )}
                {/* 1. Status Pesanan (Mode Status Timpa dari PIC HO jika sudah diproses) */}
                <div>
                  <div className="mb-1 flex items-center justify-between gap-2">
                    <label
                      htmlFor={`mobile-status-${ticket.id}`}
                      className="text-[11px] font-extrabold uppercase tracking-wide text-slate-500"
                    >
                      Status Pesanan
                    </label>
                    <div className="flex items-center gap-1.5">
                      {isWaitingPic && (
                        <span className="rounded bg-amber-100 px-1.5 py-0.25 text-[10px] font-extrabold text-amber-900">
                          Menunggu PIC HO
                        </span>
                      )}
                      {isDirty ? (
                        <span className="rounded bg-amber-100 px-1.5 py-0.25 text-[10px] font-extrabold text-amber-900">
                          Belum Disimpan
                        </span>
                      ) : isJustSaved ? (
                        <span className="inline-flex items-center gap-0.5 rounded bg-emerald-100 px-1.5 py-0.25 text-[10px] font-extrabold text-emerald-800">
                          <Check className="h-2.5 w-2.5" aria-hidden="true" />
                          Tersimpan
                        </span>
                      ) : null}
                    </div>
                  </div>

                  {/* Status Timpa dari PIC HO */}
                  {hasOverlaidPic && picProgress && (
                    <div
                      className={`mb-2 rounded-xl border px-2.5 py-2 text-[11px] ${
                        needsAcAction
                          ? "border-orange-300 bg-orange-50/90 text-orange-950"
                          : "border-emerald-200 bg-emerald-50/75 text-emerald-950"
                      }`}
                    >
                      <div className="flex flex-wrap items-center justify-between gap-1.5">
                        <span
                          className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-[11px] font-extrabold ${picProgress.pillClass}`}
                        >
                          {needsAcAction && (
                            <AlertCircle className="h-3 w-3 shrink-0" aria-hidden="true" />
                          )}
                          <span>{picProgress.label}</span>
                        </span>
                        {picProgress.picName && (
                          <span className="text-[10px] font-bold text-slate-600">
                            PIC {picProgress.picName}
                          </span>
                        )}
                      </div>
                      <p
                        className={`mt-1 text-[10.5px] leading-snug ${
                          needsAcAction
                            ? "font-bold text-orange-900"
                            : "font-medium text-slate-600"
                        }`}
                      >
                        {needsAcAction
                          ? "Perlu Tindak Lanjut AC / Toko — cek kendala atau pilih status di bawah jika ingin mengajukan ulang."
                          : `Status terbaru dari PIC HO${
                              statusMeta ? ` (pengajuan awal: ${statusMeta.label})` : ""
                            }.`}
                      </p>
                    </div>
                  )}

                  <select
                    id={`mobile-status-${ticket.id}`}
                    value={
                      isProcessedByHo ? "" : row.statusPesanan
                    }
                    onChange={(e) =>
                      handleSelectStatus(ticket, e.target.value as AcOrderStatus)
                    }
                    className={`min-h-[42px] w-full rounded-xl border px-3 text-[14px] font-extrabold focus:outline-none focus:ring-2 focus:ring-[#107C41]/20 ${getStatusSelectTone(
                      row.statusPesanan
                    )}`}
                  >
                    <option value="" className="bg-white font-semibold text-slate-500">
                      {hasOverlaidPic && picProgress
                        ? `${picProgress.label} (Ubah / Ajukan ulang...)`
                        : isProcessedByHo
                          ? `${row.statusPesanan} (Ubah status...)`
                          : "— Pilih Status Pesanan —"}
                    </option>
                    {AC_ORDER_STATUS_OPTIONS.map((opt) => (
                      <option
                        key={opt.value}
                        value={opt.value}
                        className="bg-white font-bold text-slate-900"
                      >
                        {opt.label}
                      </option>
                    ))}
                  </select>

                  {!row.statusPesanan && (
                    <p className="mt-1 flex items-start gap-1 text-[10.5px] font-semibold leading-snug text-[#00529B]">
                      <Info className="mt-0.5 h-3 w-3 shrink-0" aria-hidden="true" />
                      <span>{REQ_BATAL_INFO_TEXT}</span>
                    </p>
                  )}
                </div>

                {/* 2. Dropdown Kategori / Grouping (Wajib diisi untuk REQ BATAL / AKAN DIKIRIM / SELESAI KIRIM) */}
                {showCategoryPicker && (
                  <div>
                    <div className="mb-1 flex items-center justify-between gap-2">
                      <label
                        htmlFor={`mobile-cat-${ticket.id}`}
                        className="inline-flex items-center gap-1.5 text-[11px] font-extrabold uppercase tracking-wide text-slate-500"
                      >
                        <span>
                          {statusMeta?.needsCategory === "REQ_BATAL"
                            ? "Alasan REQ BATAL"
                            : "Kategori / Grouping"}
                        </span>
                        <span className="rounded bg-red-600 px-1 py-0.25 text-[9px] font-extrabold text-white">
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
                            className="inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 text-[11px] font-bold text-[#107C41] hover:bg-emerald-50"
                          >
                            <Plus className="h-3 w-3" aria-hidden="true" />
                            <span>Tambah Alasan</span>
                          </button>
                        )}
                    </div>

                    <select
                      id={`mobile-cat-${ticket.id}`}
                      value={row.kategoriAlasan}
                      onChange={(e) =>
                        updateDraft(ticket, { kategoriAlasan: e.target.value })
                      }
                      className={`min-h-[42px] w-full rounded-xl border px-3 text-[14px] font-semibold text-slate-900 focus:border-[#107C41] focus:outline-none focus:ring-2 focus:ring-[#107C41]/20 ${
                        missingRequiredCategory
                          ? "border-red-400 bg-red-50/70"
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
                      <div className="mt-1.5 space-y-1.5 rounded-xl border border-emerald-200 bg-emerald-50/70 p-2">
                        <input
                          type="text"
                          value={newReasonText}
                          onChange={(e) => setNewReasonText(e.target.value)}
                          placeholder="Ketik alasan REQ BATAL baru..."
                          maxLength={80}
                          className="min-h-[38px] w-full rounded-lg border border-slate-300 bg-white px-2.5 text-sm font-semibold text-slate-900 focus:border-[#107C41] focus:outline-none"
                        />
                        {addReasonError && (
                          <p className="text-[11px] font-semibold text-red-600">
                            {addReasonError}
                          </p>
                        )}
                        <div className="flex justify-end gap-1.5">
                          <button
                            type="button"
                            onClick={() => setAddingForTicketId(null)}
                            className="min-h-[34px] rounded-lg border border-slate-300 bg-white px-2.5 text-xs font-bold text-slate-700"
                          >
                            Batal
                          </button>
                          <button
                            type="button"
                            disabled={addingReason}
                            onClick={() => void handleCreateNewReason(ticket)}
                            className="inline-flex min-h-[34px] items-center gap-1 rounded-lg bg-[#107C41] px-2.5 text-xs font-bold text-white disabled:opacity-60"
                          >
                            {addingReason && (
                              <Loader2
                                className="h-3 w-3 animate-spin"
                                aria-hidden="true"
                              />
                            )}
                            <span>Simpan</span>
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                )}

                {/* 3. Bukti Foto / Otorisasi (Compact 1 baris sebelum Deskripsi) */}
                <div>
                  <button
                    type="button"
                    onClick={() => setDrawerTicketId(ticket.id)}
                    className={`flex min-h-[44px] w-full items-center justify-between gap-2.5 rounded-xl border px-3 py-1.5 text-left transition active:scale-[0.99] ${
                      needsProofWarning
                        ? "border-dashed border-red-400 bg-red-50/90 text-red-900"
                        : proof?.hasImage
                          ? "border-emerald-300 bg-emerald-50/70 text-emerald-950"
                          : proof?.approvedWithoutImage
                            ? "border-blue-300 bg-blue-50/70 text-[#00529B]"
                            : isDirty
                              ? "border-blue-200 bg-blue-50/40 text-slate-800"
                              : "border-slate-200 bg-slate-50 text-slate-700"
                    }`}
                  >
                    <div className="flex min-w-0 items-center gap-2">
                      {proof?.hasImage && proof.imageProxyUrl ? (
                        /* eslint-disable-next-line @next/next/no-img-element */
                        <img
                          src={proof.imageProxyUrl}
                          alt={`Bukti ${ticket.shipment}`}
                          className="h-8 w-8 shrink-0 rounded-md border border-emerald-300 object-cover"
                        />
                      ) : proof?.approvedWithoutImage ? (
                        <ShieldCheck
                          className="h-4 w-4 shrink-0 text-[#00529B]"
                          aria-hidden="true"
                        />
                      ) : needsProofWarning ? (
                        <Upload
                          className="h-4 w-4 shrink-0 text-red-600"
                          aria-hidden="true"
                        />
                      ) : (
                        <ImageIcon
                          className="h-4 w-4 shrink-0 text-slate-500"
                          aria-hidden="true"
                        />
                      )}

                      <div className="min-w-0">
                        <p className="truncate text-xs font-extrabold">
                          {proof?.hasImage
                            ? "Bukti Foto Terlampir"
                            : proof?.approvedWithoutImage
                              ? "Disetujui Digital (AC/AM)"
                              : needsProofWarning
                                ? "Wajib Upload Bukti / Centang Acc"
                                : "Lampirkan Bukti Foto / Otorisasi (Opsional)"}
                        </p>
                      </div>
                    </div>

                    <span
                      className={`shrink-0 rounded-md px-2 py-0.5 text-[10.5px] font-extrabold ${
                        needsProofWarning
                          ? "bg-red-600 text-white"
                          : "border border-current/25 bg-white/85"
                      }`}
                    >
                      {needsProofWarning
                        ? "WAJIB"
                        : hasValidProof
                          ? "Ubah"
                          : "Upload"}
                    </span>
                  </button>
                </div>

                {/* 4. Deskripsi / Kendala + Tombol Simpan Terlihat Langsung */}
                <div className="space-y-2">
                  <textarea
                    id={`mobile-desc-${ticket.id}`}
                    rows={2}
                    value={row.deskripsi}
                    onChange={(e) =>
                      updateDraft(ticket, { deskripsi: e.target.value })
                    }
                    aria-label={`Deskripsi atau kendala ${ticket.shipment}`}
                    placeholder="Tulis deskripsi / kendala pengiriman (opsional tapi disarankan)..."
                    className={`w-full resize-y rounded-xl border px-3 py-2 text-[14px] font-medium leading-snug text-slate-900 placeholder:text-slate-400 focus:border-[#107C41] focus:outline-none focus:ring-2 focus:ring-[#107C41]/20 ${
                      isDirty && !row.deskripsi.trim()
                        ? "border-blue-300 bg-blue-50/20"
                        : "border-slate-300 bg-white"
                    }`}
                  />

                  <button
                    type="button"
                    disabled={!row.statusPesanan || isSaving}
                    onClick={() => void saveSingleTicket(ticket)}
                    className={`flex min-h-[42px] w-full items-center justify-center gap-1.5 rounded-xl px-4 text-xs font-extrabold transition active:scale-[0.99] disabled:cursor-not-allowed disabled:opacity-45 ${
                      isDirty
                        ? "bg-[#107C41] text-white shadow-xs hover:bg-[#0B5A30]"
                        : isJustSaved
                          ? "border border-emerald-300 bg-emerald-50 text-[#107C41]"
                          : "border border-slate-300 bg-slate-100 text-slate-700 hover:bg-slate-200"
                    }`}
                  >
                    {isSaving ? (
                      <>
                        <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                        <span>Menyimpan...</span>
                      </>
                    ) : isDirty ? (
                      <>
                        <Save className="h-4 w-4" aria-hidden="true" />
                        <span>Simpan Konfirmasi</span>
                      </>
                    ) : isJustSaved ? (
                      <>
                        <CheckCircle2 className="h-4 w-4" aria-hidden="true" />
                        <span>Tersimpan ke Monitoring</span>
                      </>
                    ) : (
                      <>
                        <Save className="h-4 w-4" aria-hidden="true" />
                        <span>
                          {isTokoReq
                            ? "Validasi & Kirim REQ BATAL ke HO"
                            : row.statusPesanan
                              ? "Simpan Perubahan"
                              : "Pilih Status Pesanan Dahulu"}
                        </span>
                      </>
                    )}
                  </button>
                </div>
              </div>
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
