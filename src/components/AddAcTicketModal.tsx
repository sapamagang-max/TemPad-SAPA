"use client";

import { useEffect, useId, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  Info,
  Loader2,
  Plus,
  Store,
  X,
} from "lucide-react";
import {
  AC_ORDER_STATUS_OPTIONS,
  buildSistemSapaPayloadFromAcSheet,
  filterAcDeliveryGroupingOptions,
  getAcStatusMeta,
  REQ_BATAL_INFO_TEXT,
  requiresCategoryForStatus,
  type AcOrderStatus,
} from "@/lib/ac-am-status";
import type {
  AcStoreSummaryItem,
  DropdownOptionItem,
  MonitoringTicket,
} from "@/types/database";

export interface ManualTicketDraftForProof {
  ticketId: number;
  statusPesanan: AcOrderStatus;
  kategoriAlasan: string;
  deskripsi: string;
}

interface AddAcTicketModalProps {
  open: boolean;
  tanggal: string;
  stores: AcStoreSummaryItem[];
  defaultStoreCode?: string;
  groupingOptions: DropdownOptionItem[];
  reqBatalOptions: DropdownOptionItem[];
  onClose: () => void;
  onCreated: (
    ticket: MonitoringTicket,
    pendingReqBatalDraft?: ManualTicketDraftForProof
  ) => void;
}

export function AddAcTicketModal({
  open,
  tanggal,
  stores,
  defaultStoreCode = "",
  groupingOptions,
  reqBatalOptions,
  onClose,
  onCreated,
}: AddAcTicketModalProps) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const pressedOutsideRef = useRef(false);
  const shipmentInputRef = useRef<HTMLInputElement | null>(null);

  const titleId = useId();
  const shipmentId = useId();
  const konsumenId = useId();
  const tokoId = useId();
  const tipeId = useId();
  const statusId = useId();
  const kategoriId = useId();
  const deskripsiId = useId();

  const [shipment, setShipment] = useState("");
  const [namaKonsumen, setNamaKonsumen] = useState("");
  const [kodeToko, setKodeToko] = useState(defaultStoreCode);
  const [tipe, setTipe] = useState<"REG" | "DS">("REG");
  const [statusPesanan, setStatusPesanan] = useState<AcOrderStatus>("");
  const [kategoriAlasan, setKategoriAlasan] = useState("");
  const [deskripsi, setDeskripsi] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const deliveryGroupingOptions = useMemo(
    () => filterAcDeliveryGroupingOptions(groupingOptions),
    [groupingOptions]
  );

  const statusMeta = getAcStatusMeta(statusPesanan);
  const showCategory =
    statusMeta?.needsCategory === "REQ_BATAL" ||
    statusMeta?.needsCategory === "GROUPING";
  const categoryOptions =
    statusMeta?.needsCategory === "REQ_BATAL"
      ? reqBatalOptions
      : deliveryGroupingOptions;

  // Open/close native <dialog>
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open) {
      if (!dialog.open) {
        dialog.showModal();
      }
      window.requestAnimationFrame(() => {
        shipmentInputRef.current?.focus();
      });
    } else if (dialog.open) {
      dialog.close();
    }
  }, [open]);

  // Safari light-dismiss fallback
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;

    const isOutside = (e: PointerEvent) => {
      const r = dialog.getBoundingClientRect();
      return (
        e.clientX < r.left ||
        e.clientX > r.right ||
        e.clientY < r.top ||
        e.clientY > r.bottom
      );
    };
    const onDown = (e: PointerEvent) => {
      pressedOutsideRef.current = isOutside(e);
    };
    const onUp = (e: PointerEvent) => {
      if (pressedOutsideRef.current && isOutside(e) && !submitting) {
        dialog.close();
      }
      pressedOutsideRef.current = false;
    };

    dialog.addEventListener("pointerdown", onDown);
    dialog.addEventListener("pointerup", onUp);
    return () => {
      dialog.removeEventListener("pointerdown", onDown);
      dialog.removeEventListener("pointerup", onUp);
    };
  }, [submitting]);

  function handleStoreChange(nextCode: string) {
    setKodeToko(nextCode);
    const matched = stores.find((s) => s.kode_toko === nextCode);
    if (matched?.tipe_toko === "DS" || matched?.tipe_toko === "REG") {
      setTipe(matched.tipe_toko);
    }
  }

  function handleStatusChange(next: AcOrderStatus) {
    const prevNeed = getAcStatusMeta(statusPesanan)?.needsCategory ?? "NONE";
    const nextNeed = getAcStatusMeta(next)?.needsCategory ?? "NONE";
    setStatusPesanan(next);
    if (nextNeed === "NONE" || prevNeed !== nextNeed) {
      setKategoriAlasan("");
    }
  }

  async function handleSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setErrorMsg(null);

    const cleanShipment = shipment.trim().toUpperCase();
    const cleanKonsumen = namaKonsumen.trim();

    if (cleanShipment.length < 3) {
      setErrorMsg("No. Shipment wajib diisi (minimal 3 karakter).");
      shipmentInputRef.current?.focus();
      return;
    }
    if (cleanKonsumen.length < 2) {
      setErrorMsg("Nama Konsumen wajib diisi (minimal 2 karakter).");
      return;
    }
    if (
      statusPesanan &&
      requiresCategoryForStatus(statusPesanan) &&
      !kategoriAlasan.trim()
    ) {
      setErrorMsg(
        `Status ${statusPesanan} wajib memilih Kategori / Alasan terlebih dahulu.`
      );
      return;
    }

    setSubmitting(true);
    try {
      const isReqBatal = statusPesanan === "REQ BATAL";
      // Jika REQ BATAL, buat baris dulu berstatus "Belum" agar wajib melampirkan Bukti/Otorisasi via Drawer
      const initialPayload =
        statusPesanan && !isReqBatal
          ? buildSistemSapaPayloadFromAcSheet({
              statusPesanan,
              kategoriAlasan,
              deskripsi,
            })
          : null;

      const res = await fetch("/api/ac-am/tickets", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          shipment: cleanShipment,
          namaKonsumen: cleanKonsumen,
          tanggal,
          kodeToko: kodeToko || undefined,
          tipe,
          status: initialPayload?.status,
          grouping: initialPayload?.grouping ?? undefined,
          kendala: initialPayload?.kendala ?? undefined,
        }),
      });

      const data = await res.json();
      if (!res.ok || !data.ok) {
        setErrorMsg(data.error || "Gagal menambahkan baris pesanan baru.");
        return;
      }

      const createdTicket = data.ticket as MonitoringTicket;
      onCreated(
        createdTicket,
        isReqBatal
          ? {
              ticketId: createdTicket.id,
              statusPesanan: "REQ BATAL",
              kategoriAlasan,
              deskripsi,
            }
          : undefined
      );
      onClose();
    } catch {
      setErrorMsg("Koneksi terputus saat menambahkan baris. Coba lagi.");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <dialog
      ref={dialogRef}
      {...({ closedby: "any" } as Record<string, string>)}
      aria-labelledby={titleId}
      onClose={() => {
        if (!submitting) onClose();
      }}
      className="add-ticket-dialog"
    >
      <form
        onSubmit={(e) => void handleSubmit(e)}
        className="flex max-h-[92dvh] w-full flex-col overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-2xl"
      >
        {/* Header */}
        <div className="flex items-center justify-between gap-3 border-b border-slate-200 bg-[#107C41] px-4 py-3 text-white">
          <div className="min-w-0">
            <h1 id={titleId} className="text-sm font-extrabold sm:text-base">
              Tambah Baris Pesanan Manual
            </h1>
            <p className="text-[11px] font-medium text-emerald-100">
              Tanggal {tanggal} • Wajib isi No. Shipment &amp; Nama Konsumen
            </p>
          </div>
          <button
            type="button"
            disabled={submitting}
            onClick={() => dialogRef.current?.close()}
            aria-label="Tutup form tambah baris"
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-white/15 text-white hover:bg-white/25 disabled:opacity-50"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>

        {/* Body Form */}
        <div className="flex-1 space-y-3.5 overflow-y-auto p-4">
          {errorMsg && (
            <div
              role="alert"
              className="flex items-start gap-2 rounded-xl border border-red-200 bg-red-50 px-3 py-2 text-xs font-bold text-red-700"
            >
              <AlertCircle
                className="mt-0.5 h-4 w-4 shrink-0"
                aria-hidden="true"
              />
              <span>{errorMsg}</span>
            </div>
          )}

          {/* Field Wajib 1: No. Shipment */}
          <div>
            <label
              htmlFor={shipmentId}
              className="mb-1 block text-xs font-extrabold text-slate-800"
            >
              No. Shipment <span className="text-red-600">*</span>
            </label>
            <input
              ref={shipmentInputRef}
              id={shipmentId}
              name="shipment"
              type="text"
              required
              minLength={3}
              maxLength={80}
              autoCorrect="off"
              autoCapitalize="characters"
              spellCheck={false}
              enterKeyHint="next"
              value={shipment}
              onChange={(e) => {
                setShipment(e.target.value);
                if (errorMsg) setErrorMsg(null);
              }}
              placeholder="Contoh: S-261214-AGYQHLN"
              className="min-h-[44px] w-full rounded-xl border border-slate-300 bg-white px-3 font-mono text-[16px] font-bold uppercase text-slate-900 placeholder:font-sans placeholder:font-normal placeholder:normal-case placeholder:text-slate-400 focus:border-[#107C41] focus:outline-none focus:ring-2 focus:ring-[#107C41]/20 sm:text-sm"
            />
          </div>

          {/* Field Wajib 2: Nama Konsumen */}
          <div>
            <label
              htmlFor={konsumenId}
              className="mb-1 block text-xs font-extrabold text-slate-800"
            >
              Nama Konsumen <span className="text-red-600">*</span>
            </label>
            <input
              id={konsumenId}
              name="nama_konsumen"
              type="text"
              required
              minLength={2}
              maxLength={120}
              enterKeyHint="next"
              value={namaKonsumen}
              onChange={(e) => {
                setNamaKonsumen(e.target.value);
                if (errorMsg) setErrorMsg(null);
              }}
              placeholder="Ketik nama konsumen..."
              className="min-h-[44px] w-full rounded-xl border border-slate-300 bg-white px-3 text-[16px] font-semibold text-slate-900 placeholder:font-normal placeholder:text-slate-400 focus:border-[#107C41] focus:outline-none focus:ring-2 focus:ring-[#107C41]/20 sm:text-sm"
            />
          </div>

          {/* Opsional: Toko & Tipe */}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <div className="sm:col-span-2">
              <label
                htmlFor={tokoId}
                className="mb-1 flex items-center gap-1 text-xs font-bold text-slate-700"
              >
                <Store className="h-3.5 w-3.5 text-[#00529B]" aria-hidden="true" />
                <span>Toko Binaan (Opsional)</span>
              </label>
              <select
                id={tokoId}
                name="kode_toko"
                value={kodeToko}
                onChange={(e) => handleStoreChange(e.target.value)}
                className="min-h-[44px] w-full rounded-xl border border-slate-300 bg-white px-3 text-[15px] font-semibold text-slate-900 focus:border-[#107C41] focus:outline-none sm:text-sm"
              >
                <option value="">— Pilih Toko (Opsional) —</option>
                {stores.map((s) => (
                  <option key={s.kode_toko} value={s.kode_toko}>
                    [{s.kode_toko}] {s.nama_toko}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label
                htmlFor={tipeId}
                className="mb-1 block text-xs font-bold text-slate-700"
              >
                Tipe
              </label>
              <select
                id={tipeId}
                name="tipe"
                value={tipe}
                onChange={(e) => setTipe(e.target.value as "REG" | "DS")}
                className="min-h-[44px] w-full rounded-xl border border-slate-300 bg-white px-3 text-[15px] font-bold text-slate-900 focus:border-[#107C41] focus:outline-none sm:text-sm"
              >
                <option value="REG">REG</option>
                <option value="DS">DS</option>
              </select>
            </div>
          </div>

          {/* Opsional: Status Pesanan Langsung */}
          <div className="space-y-2.5 rounded-xl border border-slate-200 bg-slate-50/75 p-3">
            <div>
              <label
                htmlFor={statusId}
                className="mb-1 block text-xs font-extrabold text-slate-800"
              >
                Status Pesanan (Opsional — bisa diisi nanti)
              </label>
              <select
                id={statusId}
                name="status_pesanan"
                value={statusPesanan}
                onChange={(e) =>
                  handleStatusChange(e.target.value as AcOrderStatus)
                }
                className="min-h-[42px] w-full rounded-xl border border-slate-300 bg-white px-3 text-[15px] font-bold text-slate-900 focus:border-[#107C41] focus:outline-none sm:text-sm"
              >
                <option value="">— Biarkan Kosong (Isi di Daftar) —</option>
                {AC_ORDER_STATUS_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
              <p className="mt-1.5 flex items-start gap-1.5 text-[11px] font-semibold leading-snug text-[#00529B]">
                <Info
                  className="mt-0.5 h-3.5 w-3.5 shrink-0"
                  aria-hidden="true"
                />
                <span>{REQ_BATAL_INFO_TEXT}</span>
              </p>
            </div>

            {showCategory && (
              <div>
                <label
                  htmlFor={kategoriId}
                  className="mb-1 block text-xs font-bold text-slate-700"
                >
                  {statusMeta?.needsCategory === "REQ_BATAL"
                    ? "Alasan REQ BATAL"
                    : "Kategori / Grouping"}
                </label>
                <select
                  id={kategoriId}
                  name="kategori_alasan"
                  value={kategoriAlasan}
                  onChange={(e) => setKategoriAlasan(e.target.value)}
                  className="min-h-[42px] w-full rounded-xl border border-slate-300 bg-white px-3 text-[15px] font-semibold text-slate-900 focus:border-[#107C41] focus:outline-none sm:text-sm"
                >
                  <option value="">— Pilih Kategori —</option>
                  {categoryOptions.map((opt) => (
                    <option key={opt.id} value={opt.label}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </div>
            )}

            {statusPesanan === "REQ BATAL" && (
              <p className="rounded-lg border border-amber-300 bg-amber-50 px-2.5 py-1.5 text-[11px] font-bold text-amber-900">
                Setelah klik Tambah Baris, panel <strong>Bukti / Otorisasi</strong>{" "}
                akan langsung terbuka untuk melengkapi pengajuan REQ BATAL.
              </p>
            )}

            <div>
              <label
                htmlFor={deskripsiId}
                className="mb-1 block text-xs font-bold text-slate-700"
              >
                Deskripsi / Kendala (Opsional)
              </label>
              <textarea
                id={deskripsiId}
                name="deskripsi"
                rows={2}
                value={deskripsi}
                onChange={(e) => setDeskripsi(e.target.value)}
                placeholder="Tambahkan keterangan atau kendala jika ada..."
                className="w-full resize-y rounded-xl border border-slate-300 bg-white px-3 py-2 text-[15px] font-medium text-slate-900 placeholder:text-slate-400 focus:border-[#107C41] focus:outline-none sm:text-sm"
              />
            </div>
          </div>
        </div>

        {/* Footer */}
        <div className="flex items-center justify-end gap-2 border-t border-slate-200 bg-slate-50 px-4 py-3">
          <button
            type="button"
            disabled={submitting}
            onClick={() => dialogRef.current?.close()}
            className="min-h-[42px] rounded-xl border border-slate-300 bg-white px-4 text-xs font-bold text-slate-700 hover:bg-slate-100 disabled:opacity-50"
          >
            Batal
          </button>
          <button
            type="submit"
            disabled={submitting}
            className="inline-flex min-h-[42px] items-center gap-1.5 rounded-xl bg-[#107C41] px-4 text-xs font-extrabold text-white shadow-xs hover:bg-[#0B5A30] disabled:opacity-60"
          >
            {submitting ? (
              <>
                <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                <span>Menambahkan...</span>
              </>
            ) : (
              <>
                <Plus className="h-4 w-4" aria-hidden="true" />
                <span>Tambah Baris</span>
              </>
            )}
          </button>
        </div>
      </form>
    </dialog>
  );
}
