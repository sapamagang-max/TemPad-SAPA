"use client";

import { useEffect, useId, useRef, useState } from "react";
import {
  AlertCircle,
  CheckCircle2,
  ImagePlus,
  ShieldCheck,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import type { AcOrderStatus } from "@/lib/ac-am-status";
import { getWibTimeTag } from "@/lib/date";
import type { MonitoringTicket } from "@/types/database";

export interface ProofAuthorizationDraft {
  imageDataUrl: string | null;
  imageName: string | null;
  imageSizeBytes: number | null;
  approvedWithoutImage: boolean;
  approvedBy: string | null;
  updatedAt: string | null;
}

export const EMPTY_PROOF_DRAFT: ProofAuthorizationDraft = {
  imageDataUrl: null,
  imageName: null,
  imageSizeBytes: null,
  approvedWithoutImage: false,
  approvedBy: null,
  updatedAt: null,
};

export function hasValidProofAuthorization(
  proof: ProofAuthorizationDraft | null | undefined
): boolean {
  if (!proof) return false;
  return Boolean(proof.imageDataUrl || proof.approvedWithoutImage);
}

function formatFileSize(bytes: number | null): string {
  if (!bytes || bytes <= 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

interface ProofAuthorizationDrawerProps {
  open: boolean;
  ticket: MonitoringTicket | null;
  statusPesanan: AcOrderStatus;
  isYesterday: boolean;
  supervisorName?: string;
  initialProof: ProofAuthorizationDraft;
  onClose: () => void;
  onApply: (proof: ProofAuthorizationDraft, saveRowImmediately?: boolean) => void;
}

const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

export function ProofAuthorizationDrawer({
  open,
  ticket,
  statusPesanan,
  isYesterday,
  supervisorName,
  initialProof,
  onClose,
  onApply,
}: ProofAuthorizationDrawerProps) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const pressedOutsideRef = useRef(false);

  const titleId = useId();
  const fileInputId = useId();
  const approvalCheckboxId = useId();
  const approvalHintId = useId();

  const [draft, setDraft] = useState<ProofAuthorizationDraft>(initialProof);
  const [dragOver, setDragOver] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);

  const isReqBatal = statusPesanan === "REQ BATAL";
  const isComplete = hasValidProofAuthorization(draft);

  // Open/close native <dialog> via showModal() for top-layer, focus management & Esc handling
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;

    if (open) {
      if (!dialog.open) {
        dialog.showModal();
      }
    } else if (dialog.open) {
      dialog.close();
    }
  }, [open]);

  // Light-dismiss fallback for browsers without native closedby="any" (e.g., Safari)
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

    const handlePointerDown = (e: PointerEvent) => {
      pressedOutsideRef.current = isOutside(e);
    };

    const handlePointerUp = (e: PointerEvent) => {
      if (pressedOutsideRef.current && isOutside(e)) {
        dialog.close();
      }
      pressedOutsideRef.current = false;
    };

    dialog.addEventListener("pointerdown", handlePointerDown);
    dialog.addEventListener("pointerup", handlePointerUp);
    return () => {
      dialog.removeEventListener("pointerdown", handlePointerDown);
      dialog.removeEventListener("pointerup", handlePointerUp);
    };
  }, []);

  function processImageFile(file: File | null | undefined) {
    if (!file) return;
    setUploadError(null);

    if (!file.type.startsWith("image/")) {
      setUploadError("File harus berupa gambar (JPG, PNG, WEBP).");
      return;
    }

    if (file.size > MAX_IMAGE_BYTES) {
      setUploadError("Ukuran gambar maksimal 5 MB.");
      return;
    }

    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = typeof reader.result === "string" ? reader.result : null;
      if (!dataUrl) {
        setUploadError("Gagal membaca file gambar.");
        return;
      }
      setDraft((prev) => ({
        ...prev,
        imageDataUrl: dataUrl,
        imageName: file.name,
        imageSizeBytes: file.size,
        updatedAt: getWibTimeTag(),
      }));
    };
    reader.onerror = () => {
      setUploadError("Gagal membaca file gambar. Coba pilih ulang.");
    };
    reader.readAsDataURL(file);
  }

  function handleRemoveImage() {
    setDraft((prev) => ({
      ...prev,
      imageDataUrl: null,
      imageName: null,
      imageSizeBytes: null,
      updatedAt: getWibTimeTag(),
    }));
    setUploadError(null);
    if (fileInputRef.current) {
      fileInputRef.current.value = "";
    }
  }

  function handleToggleApproval(checked: boolean) {
    setUploadError(null);
    setDraft((prev) => ({
      ...prev,
      approvedWithoutImage: checked,
      approvedBy: checked ? supervisorName?.trim() || "AC / AM" : null,
      updatedAt: getWibTimeTag(),
    }));
  }

  function handleApply(saveImmediately = false) {
    if (isReqBatal && !isComplete) {
      setUploadError(
        "Untuk status REQ BATAL, wajib upload gambar bukti atau centang persetujuan otorisasi."
      );
      return;
    }
    onApply(draft, saveImmediately);
  }

  return (
    <dialog
      ref={dialogRef}
      {...({ closedby: "any" } as Record<string, string>)}
      aria-labelledby={titleId}
      onClose={onClose}
      className="proof-drawer-dialog"
    >
      {ticket && (
        <>
          {/* Header Panel Samping Kanan */}
          <div className="flex items-start justify-between gap-3 border-b border-slate-200 bg-slate-50 px-5 py-4">
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="inline-flex items-center rounded-md bg-[#00529B] px-2 py-0.5 font-mono text-[11px] font-extrabold text-white">
                  {ticket.kode_toko || "-"}
                </span>
                {isReqBatal && (
                  <span className="inline-flex items-center rounded-md bg-red-600 px-2 py-0.5 text-[10px] font-extrabold uppercase tracking-wide text-white">
                    Wajib REQ BATAL
                  </span>
                )}
                {isYesterday && (
                  <span className="inline-flex items-center rounded-md border border-amber-400 bg-amber-100 px-2 py-0.5 text-[10px] font-extrabold text-amber-900">
                    Kemarin
                  </span>
                )}
              </div>
              <h1
                id={titleId}
                className="mt-1.5 text-base font-extrabold tracking-tight text-slate-900"
              >
                Bukti &amp; Otorisasi Pengajuan
              </h1>
              <p className="mt-0.5 truncate font-mono text-xs font-semibold text-slate-600">
                {ticket.shipment} • {ticket.nama_toko || "-"}
              </p>
            </div>
            <button
              type="button"
              onClick={onClose}
              aria-label="Tutup panel bukti dan otorisasi"
              className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-slate-200 bg-white text-slate-600 transition hover:bg-slate-100 hover:text-slate-900"
            >
              <X className="h-4 w-4" aria-hidden="true" />
            </button>
          </div>

          {/* Konten Utama Panel */}
          <div className="flex-1 space-y-5 overflow-y-auto px-5 py-4">
            {isReqBatal && !isComplete && (
              <div
                role="status"
                className="flex items-start gap-2.5 rounded-xl border border-red-200 bg-red-50/90 p-3 text-xs text-red-900"
              >
                <AlertCircle
                  className="mt-0.5 h-4 w-4 shrink-0 text-red-600"
                  aria-hidden="true"
                />
                <p className="font-semibold leading-relaxed">
                  Status <strong>REQ BATAL</strong> mewajibkan salah satu dari
                  dua opsi di bawah: unggah gambar bukti atau centang
                  persetujuan otorisasi AC/AM.
                </p>
              </div>
            )}

            {uploadError && (
              <div
                role="alert"
                className="flex items-start gap-2 rounded-xl border border-red-300 bg-red-50 px-3 py-2.5 text-xs font-bold text-red-800"
              >
                <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                <span>{uploadError}</span>
              </div>
            )}

            {/* Opsi 1: Upload Gambar Bukti */}
            <section aria-label="Upload Gambar Bukti" className="space-y-2.5">
              <div className="flex items-center justify-between">
                <label
                  htmlFor={fileInputId}
                  className="text-xs font-extrabold uppercase tracking-wide text-slate-700"
                >
                  Opsi 1 • Upload Gambar Bukti
                </label>
                {draft.imageDataUrl && (
                  <span className="inline-flex items-center gap-1 rounded-full bg-emerald-100 px-2 py-0.5 text-[11px] font-bold text-emerald-800">
                    <CheckCircle2 className="h-3 w-3" aria-hidden="true" />
                    Terlampir
                  </span>
                )}
              </div>

              <input
                ref={fileInputRef}
                id={fileInputId}
                type="file"
                accept="image/*"
                className="sr-only"
                onChange={(e) => processImageFile(e.target.files?.[0])}
              />

              {draft.imageDataUrl ? (
                <div className="overflow-hidden rounded-2xl border border-slate-200 bg-slate-50 shadow-2xs">
                  <div className="relative flex max-h-56 items-center justify-center bg-slate-900/5 p-2">
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img
                      src={draft.imageDataUrl}
                      alt={draft.imageName ?? "Preview bukti gambar"}
                      className="max-h-52 w-auto rounded-xl object-contain shadow-xs"
                    />
                  </div>
                  <div className="flex items-center justify-between gap-2 border-t border-slate-200 bg-white px-3.5 py-2.5">
                    <div className="min-w-0">
                      <p className="truncate text-xs font-bold text-slate-900">
                        {draft.imageName || "Bukti gambar"}
                      </p>
                      <p className="text-[11px] text-slate-500">
                        {formatFileSize(draft.imageSizeBytes)}
                        {draft.updatedAt ? ` • Diunggah ${draft.updatedAt}` : ""}
                      </p>
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => fileInputRef.current?.click()}
                        className="inline-flex h-8 items-center gap-1 rounded-lg border border-slate-300 bg-white px-2.5 text-xs font-bold text-slate-700 hover:bg-slate-100"
                      >
                        <Upload className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>Ganti</span>
                      </button>
                      <button
                        type="button"
                        onClick={handleRemoveImage}
                        aria-label="Hapus gambar bukti"
                        className="inline-flex h-8 w-8 items-center justify-center rounded-lg border border-red-200 bg-red-50 text-red-600 hover:bg-red-100"
                      >
                        <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                      </button>
                    </div>
                  </div>
                </div>
              ) : (
                <div
                  onDragOver={(e) => {
                    e.preventDefault();
                    setDragOver(true);
                  }}
                  onDragLeave={() => setDragOver(false)}
                  onDrop={(e) => {
                    e.preventDefault();
                    setDragOver(false);
                    processImageFile(e.dataTransfer.files?.[0]);
                  }}
                  className={`flex flex-col items-center justify-center rounded-2xl border-2 border-dashed px-4 py-7 text-center transition ${
                    dragOver
                      ? "border-[#107C41] bg-emerald-50/70"
                      : "border-slate-300 bg-slate-50/70 hover:border-slate-400 hover:bg-slate-50"
                  }`}
                >
                  <div className="flex h-12 w-12 items-center justify-center rounded-2xl bg-white text-[#00529B] shadow-xs ring-1 ring-slate-200">
                    <ImagePlus className="h-6 w-6" aria-hidden="true" />
                  </div>
                  <p className="mt-3 text-sm font-bold text-slate-800">
                    Unggah foto atau tangkapan layar bukti
                  </p>
                  <p className="mt-1 text-xs text-slate-500">
                    Tarik &amp; lepas file ke sini, atau tekan tombol di bawah
                    (JPG, PNG, WEBP • maks. 5 MB)
                  </p>
                  <button
                    type="button"
                    autoFocus
                    onClick={() => fileInputRef.current?.click()}
                    className="mt-4 inline-flex min-h-[44px] items-center gap-2 rounded-xl bg-[#00529B] px-4 py-2 text-xs font-bold text-white shadow-xs transition hover:bg-[#003F7A]"
                  >
                    <Upload className="h-4 w-4" aria-hidden="true" />
                    <span>Pilih Gambar Bukti</span>
                  </button>
                </div>
              )}

              <p className="text-[11px] leading-relaxed text-slate-500">
                Catatan: Pratinjau gambar saat ini tersimpan di sesi browser
                (tahap UI/Frontend). Penyimpanan permanen Google Workspace akan
                terhubung pada tahap berikutnya.
              </p>
            </section>

            {/* Pembatas ATAU */}
            <div className="relative flex items-center py-1">
              <div className="flex-1 border-t border-slate-200" />
              <span className="mx-3 rounded-full bg-slate-100 px-2.5 py-0.5 text-[10px] font-extrabold uppercase tracking-wider text-slate-500">
                Atau Pengganti Gambar
              </span>
              <div className="flex-1 border-t border-slate-200" />
            </div>

            {/* Opsi 2: Centang Tanda Tangan / Persetujuan */}
            <section
              aria-label="Persetujuan Otorisasi Tanpa Bukti Gambar"
              className={`rounded-2xl border-2 p-4 transition ${
                draft.approvedWithoutImage
                  ? "border-[#107C41] bg-emerald-50/70"
                  : "border-slate-200 bg-white hover:border-slate-300"
              }`}
            >
              <div className="flex items-start gap-3">
                <input
                  id={approvalCheckboxId}
                  type="checkbox"
                  checked={draft.approvedWithoutImage}
                  aria-describedby={approvalHintId}
                  onChange={(e) => handleToggleApproval(e.target.checked)}
                  className="mt-0.5 h-5 w-5 shrink-0 cursor-pointer rounded border-slate-400 accent-[#107C41]"
                />
                <div className="min-w-0 flex-1">
                  <label
                    htmlFor={approvalCheckboxId}
                    className="flex cursor-pointer items-center gap-1.5 text-sm font-extrabold text-slate-900"
                  >
                    <ShieldCheck
                      className={`h-4 w-4 shrink-0 ${
                        draft.approvedWithoutImage
                          ? "text-[#107C41]"
                          : "text-slate-400"
                      }`}
                      aria-hidden="true"
                    />
                    <span>Tanda Tangan / Persetujuan Otorisasi</span>
                  </label>
                  <p
                    id={approvalHintId}
                    className="mt-1.5 text-xs leading-relaxed text-slate-600"
                  >
                    Centang kotak ini sebagai bentuk persetujuan apabila tidak
                    melampirkan bukti gambar untuk pengajuan REQ Batal.
                  </p>

                  {draft.approvedWithoutImage && (
                    <div className="mt-3 flex items-center justify-between gap-2 rounded-xl border border-emerald-200 bg-white px-3 py-2 text-[11px]">
                      <div className="min-w-0">
                        <p className="font-extrabold uppercase tracking-wide text-[#107C41]">
                          Disetujui Secara Digital
                        </p>
                        <p className="truncate font-semibold text-slate-700">
                          {draft.approvedBy || supervisorName || "AC / AM"}
                        </p>
                      </div>
                      <span className="shrink-0 rounded-md bg-emerald-100 px-2 py-0.5 font-mono text-[10px] font-bold text-emerald-800">
                        {draft.updatedAt || getWibTimeTag()}
                      </span>
                    </div>
                  )}
                </div>
              </div>
            </section>
          </div>

          {/* Footer Panel */}
          <div className="border-t border-slate-200 bg-slate-50 px-5 py-3.5">
            <div className="mb-2.5 flex items-center justify-between text-xs">
              <span className="font-semibold text-slate-600">
                Status Kelengkapan:
              </span>
              {isComplete ? (
                <span className="inline-flex items-center gap-1 font-extrabold text-[#107C41]">
                  <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
                  {draft.imageDataUrl && draft.approvedWithoutImage
                    ? "Gambar + Persetujuan Lengkap"
                    : draft.imageDataUrl
                      ? "Bukti Gambar Terlampir"
                      : "Persetujuan Otorisasi Aktif"}
                </span>
              ) : (
                <span className="font-bold text-amber-700">
                  {isReqBatal ? "Belum Memenuhi Syarat REQ BATAL" : "Opsional"}
                </span>
              )}
            </div>

            <div className="flex flex-wrap items-center justify-end gap-2">
              <button
                type="button"
                onClick={onClose}
                className="inline-flex min-h-[40px] items-center rounded-xl border border-slate-300 bg-white px-3.5 text-xs font-bold text-slate-700 hover:bg-slate-100"
              >
                Tutup
              </button>
              <button
                type="button"
                onClick={() => handleApply(false)}
                className="inline-flex min-h-[40px] items-center gap-1.5 rounded-xl border border-[#107C41] bg-emerald-50 px-3.5 text-xs font-bold text-[#107C41] hover:bg-emerald-100"
              >
                <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Terapkan</span>
              </button>
              {statusPesanan && (
                <button
                  type="button"
                  onClick={() => handleApply(true)}
                  className="inline-flex min-h-[40px] items-center gap-1.5 rounded-xl bg-[#107C41] px-4 text-xs font-bold text-white shadow-2xs hover:bg-[#0B5A30]"
                >
                  <span>Terapkan &amp; Simpan</span>
                </button>
              )}
            </div>
          </div>
        </>
      )}
    </dialog>
  );
}
