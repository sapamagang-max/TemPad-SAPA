"use client";

import { useEffect, useId, useRef, useState } from "react";
import {
  AlertCircle,
  CheckCircle2,
  CloudUpload,
  ExternalLink,
  FolderTree,
  ImagePlus,
  Loader2,
  ShieldCheck,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import type { AcOrderStatus } from "@/lib/ac-am-status";
import { getWibTimeTag } from "@/lib/date";
import { compressImageForUpload } from "@/lib/image-compress";
import type { MonitoringTicket } from "@/types/database";

export interface SavedProofMeta {
  hasImage: boolean;
  approvedWithoutImage: boolean;
  approvedBy: string | null;
  driveFileId: string | null;
  driveFileName: string | null;
  driveWebViewLink: string | null;
  imageProxyUrl: string | null;
  drivePrimaryPath: string | null;
  driveShortcutPaths: string[];
  imageSizeBytes: number | null;
  updatedAt: string | null;
}

export interface SaveProofRequestPayload {
  imageBase64?: string | null;
  removeImage?: boolean;
  approvedWithoutImage: boolean;
  statusPesanan: AcOrderStatus;
  kategoriAlasan: string;
}

export const EMPTY_SAVED_PROOF: SavedProofMeta = {
  hasImage: false,
  approvedWithoutImage: false,
  approvedBy: null,
  driveFileId: null,
  driveFileName: null,
  driveWebViewLink: null,
  imageProxyUrl: null,
  drivePrimaryPath: null,
  driveShortcutPaths: [],
  imageSizeBytes: null,
  updatedAt: null,
};

export function hasValidProofAuthorization(
  proof: SavedProofMeta | null | undefined
): boolean {
  if (!proof) return false;
  return Boolean(proof.hasImage || proof.approvedWithoutImage);
}

function formatFileSize(bytes: number | null | undefined): string {
  if (!bytes || bytes <= 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

interface ProofAuthorizationDrawerProps {
  open: boolean;
  ticket: MonitoringTicket | null;
  statusPesanan: AcOrderStatus;
  kategoriAlasan: string;
  isYesterday: boolean;
  supervisorName?: string;
  googleDriveReady?: boolean;
  initialProof: SavedProofMeta;
  onClose: () => void;
  onSaveProof: (
    payload: SaveProofRequestPayload,
    saveRowImmediately?: boolean
  ) => Promise<void>;
}

const MAX_RAW_IMAGE_BYTES = 15 * 1024 * 1024;

export function ProofAuthorizationDrawer({
  open,
  ticket,
  statusPesanan,
  kategoriAlasan,
  isYesterday,
  supervisorName,
  googleDriveReady = true,
  initialProof,
  onClose,
  onSaveProof,
}: ProofAuthorizationDrawerProps) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const pressedOutsideRef = useRef(false);

  const titleId = useId();
  const fileInputId = useId();
  const approvalCheckboxId = useId();
  const approvalHintId = useId();

  // Local pending image (baru dipilih & sudah dikompresi, belum dikirim ke Drive)
  const [pendingDataUrl, setPendingDataUrl] = useState<string | null>(null);
  const [pendingFileName, setPendingFileName] = useState<string | null>(null);
  const [pendingCompressionInfo, setPendingCompressionInfo] = useState<{
    originalBytes: number;
    compressedBytes: number;
    savedPercent: number;
    dimensions: string;
  } | null>(null);
  const [removeExistingImage, setRemoveExistingImage] = useState(false);

  const [approvedWithoutImage, setApprovedWithoutImage] = useState<boolean>(
    initialProof.approvedWithoutImage
  );

  const [compressing, setCompressing] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);

  const isReqBatal = statusPesanan === "REQ BATAL";
  const hasEffectiveImage = Boolean(
    pendingDataUrl || (initialProof.hasImage && !removeExistingImage)
  );
  const previewSrc =
    pendingDataUrl ??
    (!removeExistingImage ? initialProof.imageProxyUrl : null);
  const isComplete = hasEffectiveImage || approvedWithoutImage;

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

  async function processImageFile(file: File | null | undefined) {
    if (!file) return;
    setUploadError(null);

    if (!file.type.startsWith("image/")) {
      setUploadError("File harus berupa gambar (JPG, PNG, WEBP).");
      return;
    }

    if (file.size > MAX_RAW_IMAGE_BYTES) {
      setUploadError("Ukuran file asli maksimal 15 MB.");
      return;
    }

    setCompressing(true);
    try {
      const compressed = await compressImageForUpload(file);
      setPendingDataUrl(compressed.dataUrl);
      setPendingFileName(compressed.fileName);
      setPendingCompressionInfo({
        originalBytes: compressed.originalBytes,
        compressedBytes: compressed.compressedBytes,
        savedPercent: compressed.savedPercent,
        dimensions: `${compressed.width}×${compressed.height}px`,
      });
      setRemoveExistingImage(false);
      // Otomatis centang Tanda Tangan / Persetujuan Otorisasi saat AC mengunggah gambar bukti
      setApprovedWithoutImage(true);
    } catch (err) {
      setUploadError(
        err instanceof Error
          ? err.message
          : "Gagal mengompresi gambar. Coba pilih foto lain."
      );
    } finally {
      setCompressing(false);
    }
  }

  function handleRemoveImage() {
    setPendingDataUrl(null);
    setPendingFileName(null);
    setPendingCompressionInfo(null);
    setRemoveExistingImage(true);
    setUploadError(null);
    if (fileInputRef.current) {
      fileInputRef.current.value = "";
    }
  }

  async function handleSubmit(saveRowImmediately = false) {
    if (isReqBatal && !isComplete) {
      setUploadError(
        "Untuk status REQ BATAL, wajib upload gambar bukti atau centang persetujuan otorisasi."
      );
      return;
    }

    setUploadError(null);
    setSubmitting(true);
    try {
      await onSaveProof(
        {
          imageBase64: pendingDataUrl,
          removeImage: removeExistingImage && !pendingDataUrl,
          approvedWithoutImage,
          statusPesanan,
          kategoriAlasan,
        },
        saveRowImmediately
      );
    } catch (err) {
      setUploadError(
        err instanceof Error
          ? err.message
          : "Gagal menyimpan bukti ke Google Drive."
      );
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
              disabled={submitting}
              onClick={onClose}
              aria-label="Tutup panel bukti dan otorisasi"
              className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-slate-200 bg-white text-slate-600 transition hover:bg-slate-100 hover:text-slate-900 disabled:opacity-50"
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

            {!googleDriveReady && (
              <div
                role="status"
                className="flex items-start gap-2 rounded-xl border border-amber-300 bg-amber-50 px-3 py-2.5 text-xs font-semibold text-amber-900"
              >
                <AlertCircle
                  className="mt-0.5 h-4 w-4 shrink-0 text-amber-600"
                  aria-hidden="true"
                />
                <span>
                  Google Drive belum terkonfigurasi di server. Upload gambar
                  membutuhkan variabel Google Service Account, sedangkan opsi
                  Centang Persetujuan tetap bisa disimpan langsung ke database.
                </span>
              </div>
            )}

            {uploadError && (
              <div
                role="alert"
                className="flex items-start gap-2 rounded-xl border border-red-300 bg-red-50 px-3 py-2.5 text-xs font-bold text-red-800"
              >
                <AlertCircle
                  className="mt-0.5 h-4 w-4 shrink-0"
                  aria-hidden="true"
                />
                <span>{uploadError}</span>
              </div>
            )}

            {/* Opsi 1: Upload Gambar Bukti (Auto-Kompresi -> Google Drive Shared Drive) */}
            <section aria-label="Upload Gambar Bukti" className="space-y-2.5">
              <div className="flex items-center justify-between">
                <label
                  htmlFor={fileInputId}
                  className="text-xs font-extrabold uppercase tracking-wide text-slate-700"
                >
                  Opsi 1 • Upload Gambar Bukti
                </label>
                {hasEffectiveImage && (
                  <span className="inline-flex items-center gap-1 rounded-full bg-emerald-100 px-2 py-0.5 text-[11px] font-bold text-emerald-800">
                    <CheckCircle2 className="h-3 w-3" aria-hidden="true" />
                    {pendingDataUrl ? "Siap Diunggah" : "Tersimpan di Drive"}
                  </span>
                )}
              </div>

              <input
                ref={fileInputRef}
                id={fileInputId}
                type="file"
                accept="image/*"
                className="sr-only"
                onChange={(e) => void processImageFile(e.target.files?.[0])}
              />

              {compressing ? (
                <div className="flex flex-col items-center justify-center rounded-2xl border-2 border-dashed border-blue-300 bg-blue-50/50 px-4 py-8 text-center">
                  <Loader2
                    className="h-7 w-7 animate-spin text-[#00529B]"
                    aria-hidden="true"
                  />
                  <p className="mt-2.5 text-xs font-bold text-slate-800">
                    Mengompresi gambar agar ringan &amp; cepat dikirim...
                  </p>
                </div>
              ) : previewSrc ? (
                <div className="overflow-hidden rounded-2xl border border-slate-200 bg-slate-50 shadow-2xs">
                  <div className="relative flex max-h-56 items-center justify-center bg-slate-900/5 p-2">
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img
                      src={previewSrc}
                      alt={
                        pendingFileName ??
                        initialProof.driveFileName ??
                        "Preview bukti gambar"
                      }
                      className="max-h-52 w-auto rounded-xl object-contain shadow-xs"
                    />
                  </div>
                  <div className="space-y-2 border-t border-slate-200 bg-white px-3.5 py-2.5">
                    <div className="flex items-center justify-between gap-2">
                      <div className="min-w-0">
                        <p className="truncate text-xs font-bold text-slate-900">
                          {pendingFileName ||
                            initialProof.driveFileName ||
                            "Bukti gambar"}
                        </p>
                        {pendingCompressionInfo ? (
                          <p className="text-[11px] font-semibold text-emerald-700">
                            Terkompresi:{" "}
                            {formatFileSize(pendingCompressionInfo.originalBytes)}{" "}
                            →{" "}
                            {formatFileSize(
                              pendingCompressionInfo.compressedBytes
                            )}{" "}
                            (Hemat {pendingCompressionInfo.savedPercent}% •{" "}
                            {pendingCompressionInfo.dimensions})
                          </p>
                        ) : (
                          <p className="text-[11px] text-slate-500">
                            {formatFileSize(initialProof.imageSizeBytes)}
                            {initialProof.driveFileId
                              ? " • Tersimpan di Google Drive"
                              : ""}
                          </p>
                        )}
                      </div>
                      <div className="flex shrink-0 items-center gap-1.5">
                        <button
                          type="button"
                          disabled={submitting}
                          onClick={() => fileInputRef.current?.click()}
                          className="inline-flex h-8 items-center gap-1 rounded-lg border border-slate-300 bg-white px-2.5 text-xs font-bold text-slate-700 hover:bg-slate-100 disabled:opacity-50"
                        >
                          <Upload className="h-3.5 w-3.5" aria-hidden="true" />
                          <span>Ganti</span>
                        </button>
                        <button
                          type="button"
                          disabled={submitting}
                          onClick={handleRemoveImage}
                          aria-label="Hapus gambar bukti"
                          className="inline-flex h-8 w-8 items-center justify-center rounded-lg border border-red-200 bg-red-50 text-red-600 hover:bg-red-100 disabled:opacity-50"
                        >
                          <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                        </button>
                      </div>
                    </div>

                    {!pendingDataUrl && initialProof.driveWebViewLink && (
                      <div className="rounded-xl border border-slate-200 bg-slate-50 px-2.5 py-2 text-[11px]">
                        <div className="flex items-center justify-between gap-2">
                          <span className="inline-flex items-center gap-1 font-bold text-slate-700">
                            <FolderTree
                              className="h-3.5 w-3.5 text-[#00529B]"
                              aria-hidden="true"
                            />
                            Arsip Drive + {initialProof.driveShortcutPaths.length}{" "}
                            Pintasan
                          </span>
                          <a
                            href={initialProof.driveWebViewLink}
                            target="_blank"
                            rel="noreferrer"
                            className="inline-flex items-center gap-1 font-extrabold text-[#00529B] hover:underline"
                          >
                            <span>Buka Drive</span>
                            <ExternalLink
                              className="h-3 w-3"
                              aria-hidden="true"
                            />
                          </a>
                        </div>
                        {initialProof.drivePrimaryPath && (
                          <p
                            className="mt-1 truncate font-mono text-[10px] text-slate-500"
                            title={initialProof.drivePrimaryPath}
                          >
                            {initialProof.drivePrimaryPath}
                          </p>
                        )}
                      </div>
                    )}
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
                    void processImageFile(e.dataTransfer.files?.[0]);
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
                    Gambar otomatis dikompresi ringan &amp; disimpan rapi ke
                    Google Drive beserta pintasannya.
                  </p>
                  <button
                    type="button"
                    autoFocus
                    disabled={submitting}
                    onClick={() => fileInputRef.current?.click()}
                    className="mt-4 inline-flex min-h-[44px] items-center gap-2 rounded-xl bg-[#00529B] px-4 py-2 text-xs font-bold text-white shadow-xs transition hover:bg-[#003F7A] disabled:opacity-50"
                  >
                    <Upload className="h-4 w-4" aria-hidden="true" />
                    <span>Pilih Gambar Bukti</span>
                  </button>
                </div>
              )}

              <p className="text-[11px] leading-relaxed text-slate-500">
                File asli disimpan otomatis di folder tanggal (
                <span className="font-mono">01_ARSIP_TANGGAL</span>) dengan
                pintasan pintar menurut AM/AC/Toko, Cabang, Kategori, dan PIC
                HO (0 byte tambahan).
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
                approvedWithoutImage
                  ? "border-[#107C41] bg-emerald-50/70"
                  : "border-slate-200 bg-white hover:border-slate-300"
              }`}
            >
              <div className="flex items-start gap-3">
                <input
                  id={approvalCheckboxId}
                  type="checkbox"
                  checked={approvedWithoutImage}
                  disabled={submitting}
                  aria-describedby={approvalHintId}
                  onChange={(e) => {
                    setUploadError(null);
                    setApprovedWithoutImage(e.target.checked);
                  }}
                  className="mt-0.5 h-5 w-5 shrink-0 cursor-pointer rounded border-slate-400 accent-[#107C41]"
                />
                <div className="min-w-0 flex-1">
                  <label
                    htmlFor={approvalCheckboxId}
                    className="flex cursor-pointer items-center gap-1.5 text-sm font-extrabold text-slate-900"
                  >
                    <ShieldCheck
                      className={`h-4 w-4 shrink-0 ${
                        approvedWithoutImage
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
                    Otomatis tercentang saat Anda mengunggah gambar bukti, atau
                    centang manual sebagai bentuk persetujuan otorisasi apabila
                    tidak melampirkan bukti gambar.
                  </p>

                  {approvedWithoutImage && (
                    <div className="mt-3 flex items-center justify-between gap-2 rounded-xl border border-emerald-200 bg-white px-3 py-2 text-[11px]">
                      <div className="min-w-0">
                        <p className="font-extrabold uppercase tracking-wide text-[#107C41]">
                          Disetujui Secara Digital
                        </p>
                        <p className="truncate font-semibold text-slate-700">
                          {initialProof.approvedBy ||
                            supervisorName ||
                            "AC / AM"}
                        </p>
                      </div>
                      <span className="shrink-0 rounded-md bg-emerald-100 px-2 py-0.5 font-mono text-[10px] font-bold text-emerald-800">
                        {getWibTimeTag()}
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
                  {hasEffectiveImage && approvedWithoutImage
                    ? "Gambar + Persetujuan Lengkap"
                    : hasEffectiveImage
                      ? pendingDataUrl
                        ? "Gambar Siap Diunggah ke Drive"
                        : "Bukti Gambar Tersimpan"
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
                disabled={submitting}
                onClick={onClose}
                className="inline-flex min-h-[40px] items-center rounded-xl border border-slate-300 bg-white px-3.5 text-xs font-bold text-slate-700 hover:bg-slate-100 disabled:opacity-50"
              >
                Tutup
              </button>
              <button
                type="button"
                disabled={submitting || compressing}
                onClick={() => void handleSubmit(false)}
                className="inline-flex min-h-[40px] items-center gap-1.5 rounded-xl border border-[#107C41] bg-emerald-50 px-3.5 text-xs font-bold text-[#107C41] hover:bg-emerald-100 disabled:opacity-50"
              >
                {submitting ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                ) : (
                  <CloudUpload className="h-3.5 w-3.5" aria-hidden="true" />
                )}
                <span>{pendingDataUrl ? "Upload & Terapkan" : "Terapkan"}</span>
              </button>
              {statusPesanan && (
                <button
                  type="button"
                  disabled={submitting || compressing}
                  onClick={() => void handleSubmit(true)}
                  className="inline-flex min-h-[40px] items-center gap-1.5 rounded-xl bg-[#107C41] px-4 text-xs font-bold text-white shadow-2xs hover:bg-[#0B5A30] disabled:opacity-50"
                >
                  {submitting ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                  ) : null}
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
