"use client";

import { useMemo, useState } from "react";
import {
  AlertCircle,
  Check,
  CheckCircle2,
  Clock,
  Copy,
  Image as ImageIcon,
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
  getAcStatusMeta,
  parseTicketToAcSpreadsheet,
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
import { SlaBadge } from "@/components/SlaBadge";
import { SyncSourceBadge } from "@/components/SyncSourceBadge";
import type { DropdownOptionItem, MonitoringTicket } from "@/types/database";

interface MobileCardDraft {
  statusPesanan: AcOrderStatus;
  kategoriAlasan: string;
  deskripsi: string;
}

interface AcAmMobileCardsProps {
  tickets: MonitoringTicket[];
  groupingOptions: DropdownOptionItem[];
  reqBatalOptions: DropdownOptionItem[];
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
}

function getTicketProofKey(ticket: MonitoringTicket): string {
  return `${ticket.tanggal}|${ticket.tipe}|${ticket.shipment}`;
}

export function AcAmMobileCards({
  tickets,
  groupingOptions,
  reqBatalOptions,
  onAddReqBatalOption,
  onSaveRow,
  proofsByKey,
  googleDriveReady = true,
  onSaveProof,
  referenceDate,
  supervisorName,
  isCompletedSection = false,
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

    // Reset kategori jika jenis kebutuhan kategori berubah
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
    <div className="bg-slate-50/70 p-2.5 sm:p-3.5">
      {/* Banner Validasi REQ BATAL */}
      {validationBanner && (
        <div
          role="alert"
          className="mb-3 flex items-start gap-2 rounded-xl border border-red-300 bg-red-50 px-3.5 py-2.5 text-xs font-bold text-red-800 shadow-2xs"
        >
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-red-600" aria-hidden="true" />
          <p className="leading-relaxed">{validationBanner}</p>
        </div>
      )}

      {/* Bar Sticky Simpan Semua jika ada lebih dari 1 perubahan */}
      {dirtyTickets.length > 0 && (
        <div className="sticky top-2 z-20 mb-3 flex items-center justify-between gap-2 rounded-xl border border-[#107C41]/35 bg-[#ECFDF5]/95 px-3 py-2 shadow-md backdrop-blur-xs">
          <div className="min-w-0">
            <p className="text-xs font-extrabold text-[#065F46]">
              {dirtyTickets.length} perubahan belum disimpan
            </p>
            <p className="text-[11px] font-medium text-emerald-700">
              Ketuk tombol untuk menyimpan sekaligus.
            </p>
          </div>
          <button
            type="button"
            disabled={savingAll}
            onClick={() => void saveAllDirty()}
            className="inline-flex min-h-[40px] shrink-0 items-center gap-1.5 rounded-xl bg-[#107C41] px-3.5 text-xs font-extrabold text-white shadow-xs transition hover:bg-[#0B5A30] disabled:opacity-60"
          >
            {savingAll ? (
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
            ) : (
              <Save className="h-4 w-4" aria-hidden="true" />
            )}
            <span>Simpan ({dirtyTickets.length})</span>
          </button>
        </div>
      )}

      {/* Daftar Kartu Pendingan Mobile */}
      <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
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

          const categoryChoices =
            statusMeta?.needsCategory === "REQ_BATAL"
              ? reqBatalOptions
              : statusMeta?.needsCategory === "GROUPING"
                ? groupingOptions
                : [];

          const showCategoryPicker =
            statusMeta?.needsCategory === "REQ_BATAL" ||
            statusMeta?.needsCategory === "GROUPING";

          return (
            <article
              key={ticket.id}
              className={`overflow-hidden rounded-2xl border bg-white shadow-xs transition-shadow ${
                isDirty
                  ? "border-[#107C41] ring-2 ring-[#107C41]/20"
                  : isYesterday
                    ? "border-amber-300"
                    : isCompletedSection
                      ? "border-emerald-200"
                      : "border-slate-200"
              }`}
            >
              {/* Header Kartu: Toko, SLA, Kemarin & Status Saat Ini */}
              <div
                className={`border-b px-3.5 py-2.5 ${
                  isYesterday
                    ? "border-amber-200 bg-amber-50/75"
                    : isCompletedSection
                      ? "border-emerald-100 bg-emerald-50/50"
                      : "border-slate-100 bg-slate-50/90"
                }`}
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="inline-flex items-center rounded-md bg-slate-200 px-1.5 py-0.5 font-mono text-[10px] font-bold text-slate-700">
                        #{idx + 1}
                      </span>
                      <span className="inline-flex items-center gap-1 rounded-md bg-[#00529B] px-2 py-0.5 font-mono text-xs font-extrabold text-white">
                        <Store className="h-3 w-3" aria-hidden="true" />
                        {ticket.kode_toko || "-"}
                      </span>
                      {isYesterday && (
                        <span className="inline-flex items-center rounded-md border border-amber-400 bg-amber-100 px-2 py-0.5 text-[10px] font-extrabold text-amber-900">
                          Kemarin ({ticket.tanggal})
                        </span>
                      )}
                      {isDirty && (
                        <span className="inline-flex items-center rounded-md bg-emerald-100 px-2 py-0.5 text-[10px] font-extrabold text-[#107C41]">
                          Belum Disimpan
                        </span>
                      )}
                      {!isDirty && isJustSaved && (
                        <span className="inline-flex items-center gap-1 rounded-md bg-emerald-600 px-2 py-0.5 text-[10px] font-extrabold text-white">
                          <Check className="h-3 w-3" aria-hidden="true" />
                          Tersimpan
                        </span>
                      )}
                    </div>

                    <h3 className="mt-1 text-sm font-extrabold leading-snug text-slate-900">
                      {ticket.nama_toko || "Nama Toko Tidak Tersedia"}
                    </h3>
                  </div>

                  <div className="shrink-0">
                    {ticket.sla ? <SlaBadge sla={ticket.sla} /> : null}
                  </div>
                </div>

                {/* Strip Shipment + Konsumen + Waktu */}
                <div className="mt-2 flex flex-wrap items-center gap-x-2.5 gap-y-1.5 text-xs text-slate-600">
                  <button
                    type="button"
                    onClick={() => copyShipment(ticket)}
                    aria-label={`Salin nomor shipment ${ticket.shipment}`}
                    className="inline-flex min-h-[32px] items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-2.5 py-1 font-mono text-xs font-extrabold text-slate-900 active:bg-slate-100"
                  >
                    <span>{ticket.shipment}</span>
                    {copiedId === ticket.id ? (
                      <Check className="h-3.5 w-3.5 text-[#107C41]" aria-hidden="true" />
                    ) : (
                      <Copy className="h-3.5 w-3.5 text-slate-400" aria-hidden="true" />
                    )}
                  </button>

                  <span className="inline-flex items-center gap-1 font-semibold text-slate-700">
                    <User className="h-3.5 w-3.5 text-slate-400" aria-hidden="true" />
                    <span className="break-words">{ticket.nama_konsumen || "-"}</span>
                  </span>

                  <span className="inline-flex items-center gap-1 font-mono text-[11px] font-bold text-slate-500">
                    <Clock className="h-3 w-3" aria-hidden="true" />
                    {(ticket.last_jam ?? ticket.jam).replace(/\./g, ":")}
                  </span>

                  <span
                    className={`rounded px-1.5 py-0.5 text-[10px] font-extrabold ${
                      ticket.tipe === "DS"
                        ? "bg-blue-100 text-[#00529B]"
                        : "bg-slate-200 text-slate-700"
                    }`}
                  >
                    {ticket.tipe}
                  </span>
                </div>

                {/* Info Tambahan: Status Pusat, Kondisi Toko, Sumber Update */}
                <div className="mt-2 flex flex-wrap items-center gap-1.5 text-[11px]">
                  {ticket.status_order_pusat && (
                    <span className="rounded-md border border-slate-200 bg-white px-2 py-0.5 font-semibold text-slate-700">
                      Pusat: {ticket.status_order_pusat}
                    </span>
                  )}
                  {(ticket.kondisi_motor || typeof ticket.jumlah_personil === "number") && (
                    <span className="rounded-md border border-slate-200 bg-white px-2 py-0.5 font-semibold text-slate-600">
                      {[
                        ticket.kondisi_motor ? `Motor: ${ticket.kondisi_motor}` : null,
                        typeof ticket.jumlah_personil === "number"
                          ? `Personil: ${ticket.jumlah_personil}`
                          : null,
                      ]
                        .filter(Boolean)
                        .join(" • ")}
                    </span>
                  )}
                  {ticket.updated_by && (
                    <SyncSourceBadge
                      updatedBy={ticket.updated_by}
                      status={ticket.status}
                    />
                  )}
                </div>
              </div>

              {/* Body Form Mobile-Friendly */}
              <div className="space-y-3.5 p-3.5">
                {/* Status Proses HO jika sudah diproses (SUDAH BATAL / SUDAH DIKIRIM) */}
                {isProcessedByHo && (
                  <div className="flex items-center justify-between gap-2 rounded-xl border border-emerald-200 bg-emerald-50 px-3 py-2">
                    <span className="text-[11px] font-bold text-emerald-900">
                      Status Diproses PIC HO:
                    </span>
                    <span
                      className={`inline-flex items-center rounded-full border px-2.5 py-0.5 text-[11px] font-extrabold ${
                        statusMeta?.pillClass ?? "bg-emerald-700 text-white"
                      }`}
                    >
                      {row.statusPesanan}
                    </span>
                  </div>
                )}

                {/* 1. Pilih Status Pesanan (Tombol Besar Nyaman di Jempol) */}
                <div>
                  <p className="mb-1.5 text-[11px] font-extrabold uppercase tracking-wide text-slate-500">
                    1. Pilih Status Pesanan
                  </p>
                  <div className="grid grid-cols-2 gap-1.5">
                    {AC_ORDER_STATUS_OPTIONS.map((opt) => {
                      const isSelected = row.statusPesanan === opt.value;
                      const isWide =
                        opt.value === "BARANG DARI DC BELUM DIKIRIM" ||
                        opt.value === "BARANG SUDAH DITERIMA TIDAK BISA POD";
                      return (
                        <button
                          key={opt.value}
                          type="button"
                          onClick={() => handleSelectStatus(ticket, opt.value)}
                          aria-pressed={isSelected}
                          className={`flex min-h-[44px] items-center justify-center gap-1.5 rounded-xl border px-2.5 py-2 text-center text-xs font-extrabold leading-tight transition active:scale-[0.98] ${
                            isWide ? "col-span-2" : ""
                          } ${
                            isSelected
                              ? `${opt.pillClass} shadow-xs ring-2 ring-slate-900/20`
                              : "border-slate-200 bg-slate-50 text-slate-700 hover:bg-slate-100"
                          }`}
                        >
                          {isSelected && (
                            <Check className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                          )}
                          <span>{opt.label}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>

                {/* 2. Alasan / Kategori (muncul saat status REQ BATAL / AKAN DIKIRIM / SELESAI KIRIM) */}
                {showCategoryPicker && (
                  <div>
                    <div className="mb-1.5 flex items-center justify-between gap-2">
                      <label
                        htmlFor={`mobile-cat-${ticket.id}`}
                        className="text-[11px] font-extrabold uppercase tracking-wide text-slate-500"
                      >
                        2.{" "}
                        {statusMeta?.needsCategory === "REQ_BATAL"
                          ? "Alasan REQ BATAL"
                          : "Kategori / Grouping"}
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
                            className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] font-bold text-[#107C41] hover:bg-emerald-50"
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
                      className="min-h-[44px] w-full rounded-xl border border-slate-300 bg-white px-3 text-[14px] font-semibold text-slate-900 focus:border-[#107C41] focus:outline-none focus:ring-2 focus:ring-[#107C41]/20"
                    >
                      <option value="">
                        — Pilih{" "}
                        {statusMeta?.needsCategory === "REQ_BATAL"
                          ? "Alasan Pembatalan"
                          : "Alasan / Grouping"}{" "}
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

                    {/* Form inline tambah alasan REQ BATAL */}
                    {addingForTicketId === ticket.id && (
                      <div className="mt-2 space-y-2 rounded-xl border border-emerald-200 bg-emerald-50/60 p-2.5">
                        <input
                          type="text"
                          value={newReasonText}
                          onChange={(e) => setNewReasonText(e.target.value)}
                          placeholder="Ketik alasan baru..."
                          maxLength={80}
                          className="min-h-[40px] w-full rounded-lg border border-slate-300 bg-white px-3 text-sm font-semibold text-slate-900 focus:border-[#107C41] focus:outline-none"
                        />
                        {addReasonError && (
                          <p className="text-xs font-semibold text-red-600">
                            {addReasonError}
                          </p>
                        )}
                        <div className="flex justify-end gap-2">
                          <button
                            type="button"
                            onClick={() => setAddingForTicketId(null)}
                            className="min-h-[36px] rounded-lg border border-slate-300 bg-white px-3 text-xs font-bold text-slate-700"
                          >
                            Batal
                          </button>
                          <button
                            type="button"
                            disabled={addingReason}
                            onClick={() => void handleCreateNewReason(ticket)}
                            className="inline-flex min-h-[36px] items-center gap-1 rounded-lg bg-[#107C41] px-3 text-xs font-bold text-white disabled:opacity-60"
                          >
                            {addingReason && (
                              <Loader2
                                className="h-3.5 w-3.5 animate-spin"
                                aria-hidden="true"
                              />
                            )}
                            <span>Simpan Alasan</span>
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                )}

                {/* 3. Bukti Foto / Otorisasi (Tepat sebelum Deskripsi / Kendala) */}
                <div>
                  <div className="mb-1.5 flex items-center justify-between gap-2">
                    <span className="text-[11px] font-extrabold uppercase tracking-wide text-slate-500">
                      {showCategoryPicker ? "3." : "2."} Bukti &amp; Otorisasi
                    </span>
                    {isReqBatal && (
                      <span
                        className={`rounded-full px-2 py-0.5 text-[10px] font-extrabold ${
                          hasValidProof
                            ? "bg-emerald-100 text-emerald-800"
                            : "bg-red-100 text-red-700"
                        }`}
                      >
                        {hasValidProof ? "Terpenuhi" : "Wajib untuk REQ BATAL"}
                      </span>
                    )}
                  </div>

                  <button
                    type="button"
                    onClick={() => setDrawerTicketId(ticket.id)}
                    className={`flex min-h-[52px] w-full items-center justify-between gap-3 rounded-xl border px-3 py-2 text-left transition active:scale-[0.99] ${
                      needsProofWarning
                        ? "border-dashed border-red-400 bg-red-50/80 text-red-900 hover:bg-red-50"
                        : proof?.hasImage
                          ? "border-emerald-300 bg-emerald-50/70 text-emerald-950 hover:bg-emerald-50"
                          : proof?.approvedWithoutImage
                            ? "border-blue-300 bg-blue-50/70 text-[#00529B] hover:bg-blue-50"
                            : "border-slate-300 bg-slate-50 text-slate-700 hover:bg-slate-100"
                    }`}
                  >
                    <div className="flex min-w-0 items-center gap-2.5">
                      {proof?.hasImage && proof.imageProxyUrl ? (
                        /* eslint-disable-next-line @next/next/no-img-element */
                        <img
                          src={proof.imageProxyUrl}
                          alt={`Bukti ${ticket.shipment}`}
                          className="h-10 w-10 shrink-0 rounded-lg border border-emerald-300 object-cover"
                        />
                      ) : proof?.approvedWithoutImage ? (
                        <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-blue-100 text-[#00529B]">
                          <ShieldCheck className="h-5 w-5" aria-hidden="true" />
                        </div>
                      ) : (
                        <div
                          className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-lg ${
                            needsProofWarning
                              ? "bg-red-100 text-red-700"
                              : "bg-white text-slate-500 border border-slate-200"
                          }`}
                        >
                          {needsProofWarning ? (
                            <Upload className="h-4 w-4" aria-hidden="true" />
                          ) : (
                            <ImageIcon className="h-4 w-4" aria-hidden="true" />
                          )}
                        </div>
                      )}

                      <div className="min-w-0">
                        <p className="truncate text-xs font-extrabold">
                          {proof?.hasImage
                            ? "Bukti Foto Terlampir"
                            : proof?.approvedWithoutImage
                              ? "Disetujui Tanpa Foto (Otorisasi AC/AM)"
                              : needsProofWarning
                                ? "Upload Bukti / Centang Persetujuan"
                                : "Lampirkan Bukti Foto (Opsional)"}
                        </p>
                        <p className="truncate text-[11px] opacity-80">
                          {proof?.hasImage
                            ? proof.driveFileName || "Ketuk untuk lihat atau ganti foto"
                            : proof?.approvedWithoutImage
                              ? `Oleh ${proof.approvedBy || supervisorName || "AC/AM"}`
                              : "Ketuk untuk upload foto atau centang persetujuan"}
                        </p>
                      </div>
                    </div>

                    <span className="shrink-0 rounded-lg border border-current/25 bg-white/80 px-2.5 py-1 text-[11px] font-extrabold">
                      {hasValidProof ? "Ubah" : "Buka"}
                    </span>
                  </button>
                </div>

                {/* 4. Deskripsi / Kendala */}
                <div>
                  <label
                    htmlFor={`mobile-desc-${ticket.id}`}
                    className="mb-1.5 block text-[11px] font-extrabold uppercase tracking-wide text-slate-500"
                  >
                    {showCategoryPicker ? "4." : "3."} Deskripsi / Kendala
                  </label>
                  <textarea
                    id={`mobile-desc-${ticket.id}`}
                    rows={2}
                    value={row.deskripsi}
                    onChange={(e) =>
                      updateDraft(ticket, { deskripsi: e.target.value })
                    }
                    placeholder="Tulis keterangan atau kendala pengiriman untuk PIC HO..."
                    className="w-full resize-y rounded-xl border border-slate-300 bg-white px-3 py-2.5 text-[14px] font-medium leading-relaxed text-slate-900 placeholder:text-slate-400 focus:border-[#107C41] focus:outline-none focus:ring-2 focus:ring-[#107C41]/20"
                  />
                </div>

                {/* 5. Tombol Simpan Kartu */}
                <button
                  type="button"
                  disabled={!row.statusPesanan || isSaving}
                  onClick={() => void saveSingleTicket(ticket)}
                  className={`flex min-h-[46px] w-full items-center justify-center gap-2 rounded-xl px-4 text-sm font-extrabold transition active:scale-[0.99] disabled:cursor-not-allowed disabled:opacity-50 ${
                    isDirty
                      ? "bg-[#107C41] text-white shadow-sm hover:bg-[#0B5A30]"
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
                        {row.statusPesanan
                          ? "Simpan Ulang Konfirmasi"
                          : "Pilih Status Dahulu"}
                      </span>
                    </>
                  )}
                </button>
              </div>
            </article>
          );
        })}
      </div>

      {/* Side Drawer Bukti & Otorisasi (sama dengan versi Spreadsheet) */}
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
          if (saveRowImmediately) {
            await saveSingleTicket(drawerTicket, savedMeta);
          }
        }}
      />
    </div>
  );
}
