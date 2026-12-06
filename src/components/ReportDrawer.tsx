"use client";

import { useState } from "react";
import { X, Check, Loader2, Zap, MessageSquareWarning } from "lucide-react";
import { SlaBadge } from "@/components/SlaBadge";
import type { MonitoringTicket } from "@/types/database";

export interface DropdownOptionItem {
  id: number;
  label: string;
  urutan: number;
}

export interface DropdownOptionsMap {
  status: DropdownOptionItem[];
  kondisi_motor: DropdownOptionItem[];
  grouping: DropdownOptionItem[];
  status_konfirmasi: DropdownOptionItem[];
}

export interface ReportPayload {
  status: string;
  kondisi_motor: string | null;
  jumlah_personil: number | null;
  nama_pejabat: string | null;
  kendala: string | null;
  grouping: string | null;
}

interface ReportDrawerProps {
  tickets: MonitoringTicket[];
  options: DropdownOptionsMap;
  defaultReporterName: string;
  onSaveReporterName: (name: string) => void;
  onClose: () => void;
  onSubmit: (payload: ReportPayload) => Promise<void>;
}

const QUICK_NOTES = [
  "Driver sedang OTW antar ke konsumen",
  "Paket sudah diterima konsumen, belum update di sistem",
  "Konsumen tidak merespon / minta kirim ulang",
  "Kendala motor / driver tidak masuk",
  "Sedang antri pengantaran bertahap",
];

function resolveExistingOption(
  list: DropdownOptionItem[],
  value: string | null | undefined,
  fallback: string
): string {
  const clean = value?.trim();
  if (clean && list.some((o) => o.label === clean)) return clean;
  if (clean) return clean;
  return list[0]?.label ?? fallback;
}

export function ReportDrawer({
  tickets,
  options,
  defaultReporterName,
  onSaveReporterName,
  onClose,
  onSubmit,
}: ReportDrawerProps) {
  const isBatch = tickets.length > 1;
  const first = tickets[0];

  const [namaPejabat, setNamaPejabat] = useState(
    () => (isBatch ? defaultReporterName : first.nama_pejabat || defaultReporterName)
  );
  const [status, setStatus] = useState(() =>
    isBatch
      ? resolveExistingOption(options.status, "Proses", "Proses")
      : resolveExistingOption(
          options.status,
          first.status === "Belum" ? "Proses" : first.status,
          "Proses"
        )
  );
  const [grouping, setGrouping] = useState(() =>
    isBatch ? "" : first.grouping?.trim() || ""
  );
  const [kondisiMotor, setKondisiMotor] = useState(() =>
    isBatch ? "" : first.kondisi_motor?.trim() || ""
  );
  const [jumlahPersonil, setJumlahPersonil] = useState<string>(() =>
    !isBatch && typeof first.jumlah_personil === "number"
      ? String(first.jumlah_personil)
      : ""
  );
  const [kendala, setKendala] = useState(() =>
    isBatch ? "" : first.kendala?.trim() || ""
  );
  const [saving, setSaving] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  function applyQuickPreset(preset: "OTW" | "SELESAI" | "MOTOR" | "PUSAT") {
    if (preset === "OTW") {
      setStatus("Proses");
      setKondisiMotor("Motor Ready");
      setGrouping("Kendala Driver / Armada");
      if (!kendala.trim()) setKendala("Driver sedang OTW antar ke konsumen");
    } else if (preset === "SELESAI") {
      setStatus("Selesai");
      setGrouping("Sudah Terkirim (Belum Update)");
      if (!kendala.trim())
        setKendala("Paket sudah diterima konsumen, belum update di sistem");
    } else if (preset === "MOTOR") {
      setStatus("Proses");
      setKondisiMotor("Motor Rusak / Bengkel");
      setGrouping("Kendala Driver / Armada");
      if (!kendala.trim()) setKendala("Kendala motor / armada di toko");
    } else if (preset === "PUSAT") {
      setStatus("Eskalasi Pusat Bantuan");
      setGrouping("Kendala Aplikasi / Sistem");
      if (!kendala.trim()) setKendala("Butuh bantuan pengecekan dari Pusat / HO");
    }
  }

  async function handleFormSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!status.trim()) {
      setErrorMsg("Silakan pilih Status Penanganan terlebih dahulu.");
      return;
    }

    const parsedPersonil =
      jumlahPersonil.trim() === "" ? null : Number(jumlahPersonil.trim());
    if (
      parsedPersonil !== null &&
      (!Number.isInteger(parsedPersonil) || parsedPersonil < 0 || parsedPersonil > 99)
    ) {
      setErrorMsg("Jumlah personil harus berupa angka 0–99.");
      return;
    }

    setSaving(true);
    setErrorMsg(null);
    try {
      if (namaPejabat.trim()) {
        onSaveReporterName(namaPejabat.trim());
      }
      await onSubmit({
        status: status.trim(),
        kondisi_motor: kondisiMotor.trim() || null,
        jumlah_personil: parsedPersonil,
        nama_pejabat: namaPejabat.trim() || null,
        kendala: kendala.trim() || null,
        grouping: grouping.trim() || null,
      });
      onClose();
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : "Gagal menyimpan laporan."
      );
      setSaving(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/50 p-0 sm:items-center sm:p-4">
      <div className="max-h-[92vh] w-full max-w-2xl overflow-y-auto rounded-t-2xl border-2 border-zinc-900 bg-[#FFFDF5] p-5 sm:rounded-2xl nb-shadow-lg">
        {/* Header Modal */}
        <div className="flex items-start justify-between gap-3 border-b-2 border-zinc-900 pb-4">
          <div>
            <p className="text-xs font-extrabold uppercase tracking-wide text-[#00529B]">
              {isBatch
                ? `Isi Sekaligus (${tickets.length} Order Terpilih)`
                : "Form Laporan Order Pending"}
            </p>
            {isBatch ? (
              <h2 className="mt-0.5 text-xl font-black text-zinc-900">
                Terapkan Laporan ke {tickets.length} Shipment
              </h2>
            ) : (
              <div className="mt-1 flex flex-wrap items-center gap-2">
                <h2 className="text-xl font-black text-zinc-900">
                  {first.shipment}
                </h2>
                <SlaBadge sla={first.sla} />
              </div>
            )}
            {!isBatch && (
              <p className="mt-1 text-sm text-zinc-700">
                Konsumen: <strong>{first.nama_konsumen || "-"}</strong> •{" "}
                {first.payment || "-"} • Jam {first.last_jam || first.jam}
              </p>
            )}
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Tutup form"
            className="rounded-lg border-2 border-zinc-900 bg-white p-2 text-zinc-900 hover:bg-zinc-100"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        {/* Catatan Terakhir dari HO / Jam Sebelumnya */}
        {!isBatch && (first.kendala || first.previous_report_summary) && (
          <div className="mt-4 rounded-xl border-2 border-zinc-900 bg-amber-50 p-3.5 text-sm text-zinc-900">
            <div className="flex items-center gap-1.5 font-extrabold">
              <MessageSquareWarning className="h-4 w-4 text-amber-700" />
              <span>Catatan Sebelumnya</span>
            </div>
            {first.kendala && (
              <p className="mt-1 text-zinc-800">{first.kendala}</p>
            )}
            {first.previous_report_summary && (
              <p className="mt-1 text-xs font-semibold text-zinc-700">
                Riwayat jam {first.previous_report_summary.jam}:{" "}
                {first.previous_report_summary.status}
                {first.previous_report_summary.kendala
                  ? ` — ${first.previous_report_summary.kendala}`
                  : ""}
              </p>
            )}
          </div>
        )}

        {/* Tombol Pilih Cepat 1-Klik */}
        <div className="mt-4">
          <p className="flex items-center gap-1.5 text-xs font-extrabold uppercase tracking-wide text-zinc-700">
            <Zap className="h-4 w-4 text-[#E31E24]" />
            <span>Pilih Cepat (1 Klik Langsung Terisi):</span>
          </p>
          <div className="mt-2 grid grid-cols-1 gap-2 sm:grid-cols-2">
            <button
              type="button"
              onClick={() => applyQuickPreset("OTW")}
              className="rounded-xl border-2 border-zinc-900 bg-white px-3.5 py-2.5 text-left text-sm font-bold text-zinc-900 hover:bg-blue-50"
            >
              🛵 Sedang Diantar Driver
            </button>
            <button
              type="button"
              onClick={() => applyQuickPreset("SELESAI")}
              className="rounded-xl border-2 border-zinc-900 bg-white px-3.5 py-2.5 text-left text-sm font-bold text-zinc-900 hover:bg-emerald-50"
            >
              ✅ Sudah Diterima Konsumen
            </button>
            <button
              type="button"
              onClick={() => applyQuickPreset("MOTOR")}
              className="rounded-xl border-2 border-zinc-900 bg-white px-3.5 py-2.5 text-left text-sm font-bold text-zinc-900 hover:bg-amber-50"
            >
              🔧 Kendala Motor / Armada
            </button>
            <button
              type="button"
              onClick={() => applyQuickPreset("PUSAT")}
              className="rounded-xl border-2 border-zinc-900 bg-white px-3.5 py-2.5 text-left text-sm font-bold text-zinc-900 hover:bg-red-50"
            >
              🆘 Butuh Bantuan Pusat / HO
            </button>
          </div>
        </div>

        <form onSubmit={handleFormSubmit} className="mt-5 space-y-4">
          {errorMsg && (
            <div className="rounded-xl border-2 border-zinc-900 bg-red-50 p-3 text-sm font-bold text-[#E31E24]">
              {errorMsg}
            </div>
          )}

          {/* Pesanan Telat Karena Apa (Alasan / Grouping) */}
          <div>
            <label
              htmlFor="report-grouping"
              className="block text-sm font-extrabold text-zinc-900"
            >
              Pesanan Ini Telat Karena Apa? (Pilihan dari SistemSAPA)
            </label>
            <select
              id="report-grouping"
              value={grouping}
              onChange={(e) => setGrouping(e.target.value)}
              className="mt-1.5 w-full rounded-xl border-2 border-zinc-900 bg-white px-3.5 py-3 text-base font-bold text-zinc-900 focus:outline-none focus:ring-2 focus:ring-[#00529B]"
            >
              <option value="">-- Pilih Alasan / Jenis Masalah --</option>
              {options.grouping.map((opt) => (
                <option key={opt.id} value={opt.label}>
                  {opt.label}
                </option>
              ))}
            </select>
          </div>

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            {/* Status Penanganan */}
            <div>
              <label
                htmlFor="report-status"
                className="block text-sm font-extrabold text-zinc-900"
              >
                Status Penanganan *
              </label>
              <select
                id="report-status"
                value={status}
                onChange={(e) => setStatus(e.target.value)}
                required
                className="mt-1.5 w-full rounded-xl border-2 border-zinc-900 bg-white px-3.5 py-3 text-base font-bold text-zinc-900 focus:outline-none focus:ring-2 focus:ring-[#00529B]"
              >
                {options.status.map((opt) => (
                  <option key={opt.id} value={opt.label}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </div>

            {/* Kondisi Motor */}
            <div>
              <label
                htmlFor="report-motor"
                className="block text-sm font-extrabold text-zinc-900"
              >
                Kondisi Motor &amp; Driver
              </label>
              <select
                id="report-motor"
                value={kondisiMotor}
                onChange={(e) => setKondisiMotor(e.target.value)}
                className="mt-1.5 w-full rounded-xl border-2 border-zinc-900 bg-white px-3.5 py-3 text-base font-bold text-zinc-900 focus:outline-none focus:ring-2 focus:ring-[#00529B]"
              >
                <option value="">-- Pilih Kondisi Motor --</option>
                {options.kondisi_motor.map((opt) => (
                  <option key={opt.id} value={opt.label}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            {/* Jumlah Personil */}
            <div>
              <span className="block text-sm font-extrabold text-zinc-900">
                Jumlah Personil Toko Piket
              </span>
              <div className="mt-1.5 flex items-center gap-1.5">
                {["1", "2", "3", "4", "5"].map((num) => (
                  <button
                    key={num}
                    type="button"
                    onClick={() => setJumlahPersonil(num)}
                    className={`h-11 w-11 rounded-xl border-2 border-zinc-900 text-base font-black transition-all ${
                      jumlahPersonil === num
                        ? "bg-[#00529B] text-white"
                        : "bg-white text-zinc-900 hover:bg-zinc-100"
                    }`}
                  >
                    {num}
                  </button>
                ))}
                <input
                  type="number"
                  min={0}
                  max={99}
                  value={jumlahPersonil}
                  onChange={(e) => setJumlahPersonil(e.target.value)}
                  placeholder="Lain"
                  aria-label="Jumlah personil lainnya"
                  className="h-11 w-16 rounded-xl border-2 border-zinc-900 bg-white px-2 text-center text-base font-bold text-zinc-900"
                />
              </div>
            </div>

            {/* Nama Pelapor */}
            <div>
              <label
                htmlFor="report-reporter"
                className="block text-sm font-extrabold text-zinc-900"
              >
                Nama &amp; Jabatan Pelapor (Otomatis Diingat)
              </label>
              <input
                id="report-reporter"
                type="text"
                value={namaPejabat}
                onChange={(e) => setNamaPejabat(e.target.value)}
                placeholder="Contoh: Budi (COS)"
                maxLength={80}
                className="mt-1.5 h-11 w-full rounded-xl border-2 border-zinc-900 bg-white px-3.5 text-base font-bold text-zinc-900 placeholder:font-normal placeholder:text-zinc-400 focus:outline-none focus:ring-2 focus:ring-[#00529B]"
              />
            </div>
          </div>

          {/* Keterangan Tambahan + Quick Chips */}
          <div>
            <label
              htmlFor="report-kendala"
              className="block text-sm font-extrabold text-zinc-900"
            >
              Keterangan Tambahan / Tindak Lanjut
            </label>
            <div className="mt-1.5 flex flex-wrap gap-1.5">
              {QUICK_NOTES.map((note) => (
                <button
                  key={note}
                  type="button"
                  onClick={() => setKendala(note)}
                  className="rounded-lg border border-zinc-900 bg-white px-2.5 py-1 text-xs font-bold text-zinc-800 hover:bg-amber-50"
                >
                  + {note}
                </button>
              ))}
            </div>
            <textarea
              id="report-kendala"
              rows={3}
              value={kendala}
              onChange={(e) => setKendala(e.target.value)}
              placeholder="Tulis keterangan singkat kondisi di toko/lapangan..."
              className="mt-2 w-full rounded-xl border-2 border-zinc-900 bg-white p-3 text-base text-zinc-900 placeholder:text-zinc-400 focus:outline-none focus:ring-2 focus:ring-[#00529B]"
            />
          </div>

          <div className="sticky -bottom-5 -mx-5 mt-2 flex flex-col-reverse gap-2 border-t-2 border-zinc-900 bg-[#FFFDF5] px-5 py-3.5 sm:static sm:mx-0 sm:flex-row sm:justify-end sm:px-0 sm:pb-0">
            <button
              type="button"
              onClick={onClose}
              disabled={saving}
              className="rounded-xl border-2 border-zinc-900 bg-white px-5 py-3 text-base font-extrabold text-zinc-900 hover:bg-zinc-100"
            >
              Batal
            </button>
            <button
              type="submit"
              disabled={saving}
              className="inline-flex items-center justify-center gap-2 rounded-xl border-2 border-zinc-900 bg-[#10B981] px-6 py-3.5 text-base font-extrabold text-white transition-all hover:bg-emerald-600 active:translate-x-[2px] active:translate-y-[2px] disabled:opacity-60 sm:py-3 nb-shadow-sm"
            >
              {saving ? (
                <Loader2 className="h-5 w-5 animate-spin" />
              ) : (
                <Check className="h-5 w-5" />
              )}
              <span>Simpan Laporan ke SistemSAPA</span>
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
